# Running StemTube with Docker behind Tailscale

The container listens on `127.0.0.1:5011` of the server only. Devices on your
tailnet reach it through `tailscale serve`, which adds HTTPS with a real
`*.ts.net` certificate. HTTPS matters: the mixer's time-stretch / pitch shift
(AudioWorklet), the PWA install and microphone recording only work in a secure
context, which a plain `http://100.x.y.z:5011` address is not.

## 1. Server prerequisites (Debian / Ubuntu)

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER        # log out and back in
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

In the Tailscale admin console (DNS page) enable **MagicDNS** and **HTTPS Certificates**.

## 2. Build and start

```bash
git clone <this repository> stemtube && cd stemtube
docker compose up -d --build         # first build: 10-20 min, image ~6 GB
docker compose logs stemtube | grep -A3 "INITIAL ADMIN"   # admin password (first start only)
```

All state lives in `./data` (database, config, downloads/stems, model weights,
logs, sessions, cookies, secret key). The downloads directory is pinned to that
volume at every start, so leave it alone in the Admin panel. Back up that folder; the image can be
rebuilt at any time.

### NVIDIA GPU (optional)

Install the NVIDIA driver and `nvidia-container-toolkit` on the host, then:

```bash
TORCH_VARIANT=cu124 docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d --build
```

Without a GPU everything works on CPU, only slower (Demucs: a few minutes per
song; set the Whisper model to `medium` or `small` in Admin > System Settings).
The MVSep Mega fine-stem model needs CUDA.

## 3. Publish on the tailnet

```bash
sudo tailscale serve --bg 5011
tailscale serve status
```

Open `https://<server-name>.<tailnet>.ts.net` on any device of the tailnet.
WebSockets (progress, jam sessions) go through `tailscale serve` as is.
To stop publishing: `sudo tailscale serve --https=443 off`.

## Everyday commands

```bash
docker compose logs -f stemtube      # logs
docker compose restart stemtube      # restart (also updates yt-dlp)
git pull && docker compose up -d --build                 # update the app
docker compose exec stemtube python reset_admin_password.py
```

YouTube cookies: put a `youtube_cookies.txt` export in `./data/` (or use the
upload in the Admin panel).
