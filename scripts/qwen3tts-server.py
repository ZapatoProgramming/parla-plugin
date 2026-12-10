#!/usr/bin/env python3
"""Servidor local de Qwen3-TTS (MLX, Apple Silicon) para Vozalumbre: habla con la voz de un audio de referencia.

Carga el modelo una sola vez y responde con el protocolo de local_tts_server.py:
  GET  /health      200 cuando ya acepta peticiones (mientras carga, el puerto aún no escucha)
  POST /synthesize  {"text": "..."} -> audio/wav PCM16 mono 24 kHz, o {"error": "..."}

Clona la voz en modo ICL (audio + transcripción exacta), que copia el timbre y la forma de hablar mejor que solo
el audio. La referencia debe ser tuya o de alguien que te haya dado permiso: Vozalumbre no trae ninguna.

Lo que el modelo calcula de la voz (los códigos del audio, la transcripción tokenizada y la huella del hablante) es
igual en cada frase: se calcula una vez y, con --snapshot-dir, se guarda en disco como instantánea para los siguientes
arranques. Se nombra por su contenido: si cambian el audio, la transcripción o el modelo, se calcula otra.

Para descargar el modelo sin arrancar el servidor:
  .venv/bin/python scripts/qwen3tts-server.py --download-only
"""

import argparse
import hashlib
import os
import sys

from local_tts_server import serve, wav_bytes

DEFAULT_MODEL = 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit'
# Sin límite, MLX guarda en caché la memoria que suelta cada paso de la generación hasta vaciarla al final de la
# frase, y el proceso llega a picos de 11 GB. Con 512 MB el pico baja a unos 8 GB sin que la síntesis tarde más.
MLX_CACHE_LIMIT_BYTES = 512 * 1024 * 1024
# Cambia el nombre de las instantáneas: súbelo si cambia lo que se guarda en ellas, para que no se lean las viejas.
SNAPSHOT_FORMAT = 1
# Sin stream, mlx-audio decodifica en cada frase la referencia entera junto con la frase y luego la recorta. Con
# stream le da al decodificador (causal) solo los últimos 25 códigos de la referencia como contexto, como hace el
# propio decodificador al trabajar por trozos; y con un intervalo mayor que cualquier frase decodifica una sola vez.
DECODE_ONCE_SECONDS = 3600.0


def parse_args():
    parser = argparse.ArgumentParser(description='Servidor local de Qwen3-TTS para Vozalumbre.')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int)
    parser.add_argument('--ref-audio', help='Audio de la voz a clonar (5–12 s, una sola voz, sin ruido).')
    parser.add_argument('--ref-text', help='Archivo de texto con la transcripción exacta del audio de referencia.')
    parser.add_argument('--model', default=DEFAULT_MODEL, help='Un modelo Base de mlx-community.')
    parser.add_argument('--language', default='spanish', help='"spanish", "english"… o "auto".')
    parser.add_argument('--temperature', type=float, default=0.9)
    parser.add_argument('--snapshot-dir', help='Carpeta donde guardar la instantánea de la voz. Sin ella no se guarda.')
    parser.add_argument('--download-only', action='store_true', help='Descarga y carga el modelo, y termina.')
    args = parser.parse_args()
    if not args.download_only and (args.port is None or not args.ref_audio or not args.ref_text):
        parser.error('--port, --ref-audio y --ref-text son obligatorios salvo con --download-only')
    return args


def read_ref_text(path):
    with open(path, encoding='utf-8') as file:
        text = file.read().strip()
    # Sin transcripción, Qwen3-TTS solo copia el timbre y pierde la forma de hablar.
    if not text:
        sys.exit(f'qwen3tts-server: la transcripción de referencia está vacía: {path}')
    return text


def snapshot_path(directory, model_name, ref_audio_path, ref_text):
    """Ruta de la instantánea de esta voz con este modelo, nombrada por el contenido de los tres."""
    digest = hashlib.sha256(f'{SNAPSHOT_FORMAT}\0{model_name}\0{ref_text}\0'.encode())
    with open(ref_audio_path, 'rb') as file:
        digest.update(file.read())
    return os.path.join(directory, f'{digest.hexdigest()[:16]}.npz')


def log(message):
    print(f'qwen3tts-server: {message}', file=sys.stderr)


class ClonedVoice:
    """La voz de referencia y lo que el modelo calcula de ella, para no recalcularlo en cada frase ni en cada arranque.

    mlx-audio ya guarda en model._icl_cache los códigos y la transcripción tokenizada, pero solo en memoria, y la huella
    del hablante la recalcula en cada frase. Ambas cosas son internas de mlx-audio: si cambian, la voz sigue sonando
    igual y solo se pierde el ahorro, que se avisa en el log.
    """

    def __init__(self, model, audio, text):
        self.model = model
        # El mismo mx.array en cada frase: mlx-audio no relee ni remuestrea el archivo, y la huella se reconoce por él.
        self.audio = audio
        self.text = text
        self.speaker_embedding = None
        self._extract_speaker_embedding = model.extract_speaker_embedding
        model.extract_speaker_embedding = self._speaker_embedding

    def _speaker_embedding(self, audio, sr=24000):
        if audio is not self.audio:
            return self._extract_speaker_embedding(audio, sr)
        if self.speaker_embedding is None:
            self.speaker_embedding = self._extract_speaker_embedding(audio, sr)
        return self.speaker_embedding

    def _icl_key(self):
        # La misma clave que usa mlx-audio en _prepare_icl_generation_inputs.
        return (self.text, (self.audio.size, float(self.audio.sum())))

    def _icl_cache(self):
        cache = getattr(self.model, '_icl_cache', None)
        return cache if isinstance(cache, dict) else None

    def load(self, path):
        """Carga la instantánea si existe. Devuelve si la cargó."""
        import mlx.core as mx

        cache = self._icl_cache()
        if cache is None or not os.path.exists(path):
            return False
        try:
            arrays = mx.load(path)
            cache[self._icl_key()] = (arrays['ref_codes'], arrays['ref_text_ids'])
            self.speaker_embedding = arrays['speaker_embedding']
        except Exception as error:
            log(f'no pude leer la instantánea {path} ({error}); la vuelvo a calcular')
            return False
        return True

    def save(self, path):
        """Guarda lo que el modelo calculó de la voz en la primera frase."""
        import mlx.core as mx

        cache = self._icl_cache()
        entry = cache.get(self._icl_key()) if cache is not None else None
        if entry is None or self.speaker_embedding is None:
            log('mlx-audio ya no guarda la voz donde esperaba: no se crea la instantánea')
            return
        ref_codes, ref_text_ids = entry
        os.makedirs(os.path.dirname(path), exist_ok=True)
        # Se escribe aparte y se renombra: una instantánea a medias nunca se toma por buena.
        partial = f'{path[:-len(".npz")]}.{os.getpid()}.partial.npz'
        try:
            mx.savez(partial, ref_codes=ref_codes, ref_text_ids=ref_text_ids, speaker_embedding=self.speaker_embedding)
            os.replace(partial, path)
        except OSError as error:
            log(f'no pude guardar la instantánea {path} ({error})')
            if os.path.exists(partial):
                os.remove(partial)

    def check_reused(self):
        """Tras la primera frase, la caché de mlx-audio solo debe tener la voz cargada: si hay otra, no se usó."""
        cache = self._icl_cache()
        if cache is not None and list(cache) != [self._icl_key()]:
            log('mlx-audio no usó la instantánea (¿cambió su caché?): la voz se recalcula en cada arranque')


def main():
    args = parse_args()
    ref_text = None if args.download_only else read_ref_text(args.ref_text)

    # Importar MLX y cargar el modelo tarda: se hace antes de abrir el puerto.
    import mlx.core as mx
    import numpy as np
    from mlx_audio.tts.utils import load_model
    from mlx_audio.utils import load_audio

    mx.set_cache_limit(MLX_CACHE_LIMIT_BYTES)
    model = load_model(args.model)
    if args.download_only:
        print('Qwen3-TTS descargado y listo.')
        return

    voice = ClonedVoice(model, load_audio(args.ref_audio, sample_rate=model.sample_rate), ref_text)
    snapshot = args.snapshot_dir and snapshot_path(args.snapshot_dir, args.model, args.ref_audio, ref_text)
    loaded = bool(snapshot) and voice.load(snapshot)

    def synthesize(text):
        segments = [
            np.asarray(result.audio, dtype=np.float32)
            for result in model.generate(
                text=text,
                ref_audio=voice.audio,
                ref_text=voice.text,
                lang_code=args.language,
                temperature=args.temperature,
                stream=True,
                streaming_interval=DECODE_ONCE_SECONDS,
            )
        ]
        if not segments:
            raise RuntimeError('el modelo no generó audio')
        return wav_bytes(np.concatenate(segments), model.sample_rate)

    # La primera frase calcula la voz si no había instantánea, y compila lo que MLX compila la primera vez:
    # se dice ahora para que la primera respuesta no espere.
    synthesize('Hola.')
    if loaded:
        voice.check_reused()
    elif snapshot:
        voice.save(snapshot)
    serve('qwen3tts-server', args.host, args.port, synthesize)


if __name__ == '__main__':
    main()
