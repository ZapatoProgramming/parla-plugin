#!/usr/bin/env python3
"""Servidor local de Smart Turn (pipecat-ai/smart-turn, BSD-2) para Vozalumbre.

Decide si el usuario terminó su turno por cómo suena la frase (entonación, ritmo), no por cuánto dura el silencio.
Carga el modelo ONNX una sola vez y responde:
  GET  /health   200 cuando ya acepta peticiones (mientras carga, el puerto aún no escucha)
  POST /predict  PCM16 little-endian mono 16 kHz de la frase -> {"probability": 0..1}, o {"error": "..."}

Solo necesita numpy y onnxruntime. El preprocesado reproduce el de la referencia (inference.py de smart-turn, con
WhisperFeatureExtractor(chunk_length=8)) sin depender de transformers.

Para comprobar el modelo sin arrancar el servidor:
  .venv/bin/python scripts/smart-turn-server.py --check --model ~/.cache/parla-plugin/smart-turn-v3.2-cpu.onnx
"""

import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

import numpy as np

SAMPLE_RATE = 16_000
# El modelo ve los últimos 8 s de la frase; lo que falta se rellena con ceros por delante.
WINDOW_SAMPLES = 8 * SAMPLE_RATE
N_FFT = 400
HOP_LENGTH = 160
N_MELS = 80
# Una frase de 90 s en PCM16 son ~2,9 MB; el cliente ya envía solo los últimos 8 s.
MAX_BODY_BYTES = 4_000_000


def _hertz_to_mel(freq):
    """Escala mel de Slaney, la de Whisper."""
    freq = np.asarray(freq, dtype=np.float64)
    mels = 3.0 * freq / 200.0
    log_region = freq >= 1000.0
    mels[log_region] = 15.0 + np.log(freq[log_region] / 1000.0) * (27.0 / np.log(6.4))
    return mels


def _mel_to_hertz(mels):
    mels = np.asarray(mels, dtype=np.float64)
    freq = 200.0 * mels / 3.0
    log_region = mels >= 15.0
    freq[log_region] = 1000.0 * np.exp((np.log(6.4) / 27.0) * (mels[log_region] - 15.0))
    return freq


def _mel_filters():
    """Banco de filtros triangulares (N_FFT/2+1, N_MELS) con normalización de Slaney, de 0 a 8 kHz."""
    fft_freqs = np.linspace(0, SAMPLE_RATE // 2, N_FFT // 2 + 1)
    mel_edges = np.linspace(_hertz_to_mel(np.array([0.0]))[0], _hertz_to_mel(np.array([8000.0]))[0], N_MELS + 2)
    filter_freqs = _mel_to_hertz(mel_edges)
    filter_diff = np.diff(filter_freqs)
    slopes = filter_freqs[None, :] - fft_freqs[:, None]
    down = -slopes[:, :-2] / filter_diff[:-1]
    up = slopes[:, 2:] / filter_diff[1:]
    filters = np.maximum(0.0, np.minimum(down, up))
    return filters * (2.0 / (filter_freqs[2 : N_MELS + 2] - filter_freqs[:N_MELS]))[None, :]


MEL_FILTERS = _mel_filters()
# Hann periódica, como torch.hann_window.
WINDOW = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N_FFT) / N_FFT)


def features(pcm_bytes):
    """PCM16 de la frase -> entrada del modelo (1, 80, 800) float32."""
    audio = np.frombuffer(pcm_bytes, dtype='<i2').astype(np.float32) / 32768.0
    audio = audio[-WINDOW_SAMPLES:]
    audio = np.pad(audio, (WINDOW_SAMPLES - len(audio), 0))
    # Media cero y varianza uno sobre la ventana entera, ceros de relleno incluidos (do_normalize).
    audio = (audio - audio.mean()) / np.sqrt(audio.var() + 1e-7)

    padded = np.pad(audio.astype(np.float64), (N_FFT // 2, N_FFT // 2), mode='reflect')
    frames = np.lib.stride_tricks.sliding_window_view(padded, N_FFT)[::HOP_LENGTH]
    power = np.abs(np.fft.rfft(frames * WINDOW, axis=-1)) ** 2
    # Whisper descarta el último frame: 801 -> 800.
    mel = power[:-1] @ MEL_FILTERS
    log_spec = np.log10(np.maximum(mel, 1e-10)).T
    log_spec = np.maximum(log_spec, log_spec.max() - 8.0)
    return ((log_spec + 4.0) / 4.0).astype(np.float32)[None, :, :]


def load_model(path, threads):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.inter_op_num_threads = 1
    if threads:
        options.intra_op_num_threads = threads
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    session = ort.InferenceSession(path, sess_options=options, providers=['CPUExecutionProvider'])
    input_name = session.get_inputs()[0].name

    def predict(pcm_bytes):
        # La salida ya es la probabilidad: el modelo exportado incluye la sigmoide.
        output = session.run(None, {input_name: features(pcm_bytes)})[0]
        return float(np.asarray(output).reshape(-1)[0])

    return predict


def parse_args():
    parser = argparse.ArgumentParser(description='Servidor local de Smart Turn para Vozalumbre.')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int)
    parser.add_argument('--model', required=True, help='Ruta al .onnx de Smart Turn (p. ej. smart-turn-v3.2-cpu.onnx).')
    parser.add_argument('--threads', type=int, default=0, help='Hilos de onnxruntime. 0: los que elija onnxruntime.')
    parser.add_argument('--check', action='store_true', help='Carga el modelo, hace una predicción y termina.')
    args = parser.parse_args()
    if not args.check and args.port is None:
        parser.error('--port es obligatorio salvo con --check')
    return args


def serve(host, port, predict):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == '/health':
                self._send(200, 'text/plain', b'ok')
            else:
                self._send_json(404, {'error': 'Ruta desconocida.'})

        def do_POST(self):
            if self.path != '/predict':
                return self._send_json(404, {'error': 'Ruta desconocida.'})
            try:
                length = int(self.headers.get('Content-Length') or 0)
            except ValueError:
                return self._send_json(400, {'error': 'Content-Length inválido.'})
            if length > MAX_BODY_BYTES:
                return self._send_json(413, {'error': 'Audio demasiado largo.'})
            body = self.rfile.read(length)
            if len(body) < 2 or len(body) % 2:
                return self._send_json(400, {'error': 'El cuerpo debe ser PCM16 mono 16 kHz.'})
            try:
                probability = predict(body)
            except Exception as error:
                print(f'smart-turn-server: {error}', file=sys.stderr)
                return self._send_json(500, {'error': str(error)})
            self._send_json(200, {'probability': probability})

        def _send(self, status, content_type, payload):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def _send_json(self, status, body):
            self._send(status, 'application/json', json.dumps(body).encode('utf-8'))

        def log_message(self, format, *args):
            # Sin log por petición: stderr queda para los errores que Vozalumbre muestra al fallar.
            pass

    # Un solo hilo: las pausas llegan de una en una.
    server = HTTPServer((host, port), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main():
    args = parse_args()
    # Cargar onnxruntime y el modelo tarda un momento: se hace antes de abrir el puerto.
    predict = load_model(args.model, args.threads)
    # La primera inferencia es más lenta: se hace ahora para que la primera pausa no la pague.
    silence = np.zeros(SAMPLE_RATE, dtype='<i2').tobytes()
    probability = predict(silence)
    if args.check:
        print(f'Smart Turn listo (probabilidad con 1 s de silencio: {probability:.3f}).')
        return
    serve(args.host, args.port, predict)


if __name__ == '__main__':
    main()
