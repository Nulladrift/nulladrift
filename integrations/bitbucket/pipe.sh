#!/bin/sh
# Runs stanchit check in the repository Bitbucket mounted for the pipe. stanchit was installed
# when the image was built; nothing is fetched here, and nothing in the clone is run as stanchit.
#
# Variables: ARGS (more arguments for check), JUNIT ("true" writes test-results/stanchit.xml,
# which Bitbucket shows in the Tests tab). With STANCHIT_BITBUCKET_TOKEN passed in,
# ARGS="--comment" comments on the pull request. VERSION, if passed, must be the release this
# image holds: another release is another tag of the pipe.
set -u
stanchit=/usr/local/bin/stanchit
built="$("$stanchit" --version)" || exit 2
if [ -n "${VERSION:-}" ] && [ "$VERSION" != "$built" ]; then
  echo "stanchit: this pipe runs stanchit ${built}; for ${VERSION}, use stanchit/stanchit-pipe:${VERSION}" >&2
  exit 2
fi
cd "${BITBUCKET_CLONE_DIR:-.}" || exit 2
ARGS="${ARGS:-}"
if [ "${JUNIT:-false}" = "true" ]; then
  # The pipe runs as uid 1000, not root, and the clone may be root's.
  if ! mkdir -p test-results 2>/dev/null || [ ! -w test-results ]; then
    echo "stanchit: this pipe runs as uid $(id -u) and cannot write test-results/ in the clone; create it writable first (mkdir -p test-results && chmod 777 test-results), or leave JUNIT unset" >&2
    exit 2
  fi
  # shellcheck disable=SC2086
  "$stanchit" check --junit ${ARGS} > test-results/stanchit.xml
else
  # shellcheck disable=SC2086
  "$stanchit" check ${ARGS}
fi
