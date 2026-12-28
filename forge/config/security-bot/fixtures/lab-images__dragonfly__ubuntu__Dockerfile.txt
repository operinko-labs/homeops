FROM ghcr.io/dragonflydb/dragonfly:v2.2.1@sha256:5fb33b152ccf54d304e1914cb6b94e0a18f06a70140762f50ed51a63de49c858

LABEL org.opencontainers.image.source="https://github.com/operinko-labs/lab-images" \
      org.opencontainers.image.description="Dragonfly with Ubuntu security updates applied"

# Upstream builds on ubuntu:22.04 and ships whatever package versions that
# base had at release time; apply the security updates published since.
RUN apt-get update \
    && apt-get -y upgrade --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
