FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392
WORKDIR /app
COPY --chown=1000:1000 docker/stub.mjs /app/stub.mjs
COPY --chown=1000:1000 docker/files.mjs /app/files.mjs
COPY --chown=1000:1000 docker/policy.mjs /app/policy.mjs
COPY --chown=1000:1000 docker/generated/ /app/
COPY --chmod=755 docker/no-core-dumps.sh /usr/local/bin/no-core-dumps
# The work volume's mount point (files service), owned by the service's user: an empty volume takes its owner from
# here, so the service can create /work/uploads and /work/documents. /policy likewise for the browser's policy.
RUN mkdir /work /policy && chown 1000:1000 /work /policy
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/no-core-dumps"]
CMD ["node", "/app/stub.mjs"]
