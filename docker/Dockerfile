# StemTube in a container. Build from the repository root:
#   docker compose build                         (CPU)
#   TORCH_VARIANT=cu124 docker compose build     (NVIDIA GPU)
FROM python:3.12-slim-bookworm

# cpu | cu124 | cu121 | cu118 -> PyTorch wheel index
ARG TORCH_VARIANT=cpu

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    DENO_INSTALL=/usr/local \
    STEMTUBE_HOST=0.0.0.0 \
    STEMTUBE_PORT=5011

RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg git curl unzip ca-certificates build-essential libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

# Deno: JS runtime for the yt-dlp YouTube challenge solver
RUN curl -fsSL https://deno.land/install.sh | sh -s -- -y && deno --version

# Same order and pins as setup_dependencies.py
RUN pip install --upgrade pip \
    && pip install torch torchaudio --index-url "https://download.pytorch.org/whl/${TORCH_VARIANT}" \
    && pip install Cython numpy==1.26.4 \
    && pip install --no-build-isolation madmom==0.16.1 \
    && pip install demucs==4.0.1 beartype rotary_embedding_torch==0.3.5 \
    && pip install aiotube beautifulsoup4 Flask Flask-Login Flask-Session Flask-SocketIO \
        eventlet requests python-dotenv Pillow librosa==0.11.0 soundfile scipy==1.17.1 \
        scikit-learn yt-dlp yt-dlp-ejs faster-whisper msaf pychord reportlab numpy==1.26.4 \
    && if [ "${TORCH_VARIANT}" != "cpu" ]; then pip install nvidia-cudnn-cu12; fi

WORKDIR /app
COPY . /app

RUN python patch_madmom.py \
    && git clone --depth 1 https://github.com/szaza/guitar-chords-db-json.git \
        static/js/datas/guitar-chords-db-json \
    && chmod +x docker/entrypoint.sh

# Everything that must survive a rebuild lives in /data (see entrypoint.sh)
VOLUME ["/data"]
EXPOSE 5011

ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["python", "app.py"]
