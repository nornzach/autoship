apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  xvfb xauth libgtk-3-0 libgbm1 libnss3 libasound2 libxss1 libxtst6 fonts-liberation
rm -rf /var/lib/apt/lists/*
npm install --global bun@1.4.4
