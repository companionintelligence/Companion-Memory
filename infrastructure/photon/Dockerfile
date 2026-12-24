# Photon geocoder (https://github.com/komoot/photon, Apache-2.0). The image holds
# only the server; update-data.sh fetches the OpenStreetMap database (ODbL).
FROM eclipse-temurin:21-jre

# Before ADD, which would create it with the mode of the file: no way in for a non-root user.
WORKDIR /photon

# To upgrade: take both values from the GitHub release, and check that the
# database major version in update-data.sh still matches.
ARG PHOTON_VERSION=1.3.0
ARG PHOTON_SHA256=a89707c0045e4807b2a1180e132e68e108d998709f48b6c94b98a6e281f571a5
ADD --checksum=sha256:${PHOTON_SHA256} --chmod=644 \
  https://github.com/komoot/photon/releases/download/${PHOTON_VERSION}/photon-${PHOTON_VERSION}.jar \
  /photon/photon.jar

EXPOSE 2322

# `current` is a symlink that update-data.sh moves to each new database.
# exec, so the server receives the stop signal and closes the database cleanly.
ENTRYPOINT ["sh", "-c", "exec java -Xmx\"${PHOTON_HEAP:-4g}\" -jar photon.jar serve -data-dir \"$(readlink -f /data/current)\" -listen-ip 0.0.0.0 -default-language en"]
