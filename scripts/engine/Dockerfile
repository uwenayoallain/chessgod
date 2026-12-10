# syntax=docker/dockerfile:1
#
# The crawler's image: Node, plus Stockfish 19 compiled for the CPU that builds
# the image. The crawler's code is not in it (./scripts is a bind mount), so a
# code change never rebuilds the engine.

FROM node:24-alpine AS engine
RUN apk add --no-cache g++ make git
WORKDIR /build
COPY build-native.sh verify-native.mjs native.mjs nnue.mjs ./
# `nets` is frontend/public/stockfish, where the network file already is.
RUN --mount=type=bind,from=nets,target=/nets \
    NET_DIR=/nets sh build-native.sh /out/stockfish-19 \
    && node verify-native.mjs /out/stockfish-19

FROM node:24-alpine
COPY --from=engine /out/stockfish-19 /usr/local/bin/stockfish-19
ENV STOCKFISH_BIN=/usr/local/bin/stockfish-19
