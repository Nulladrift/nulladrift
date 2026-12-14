#!/bin/sh
# Runs stanchly check in the repository Bitbucket mounted for the pipe. stanchly was installed
# when the image was built; nothing is fetched here, and nothing in the clone is run as stanchly.
#
# Variables: ARGS (more arguments for check), JUNIT ("true" writes test-results/stanchly.xml,
# which Bitbucket shows in the Tests tab). With STANCHLY_BITBUCKET_TOKEN passed in,
# ARGS="--comment" comments on the pull request. VERSION, if passed, must be the release this
# image holds: another release is another tag of the pipe.
set -u
stanchly=/usr/local/bin/stanchly
built="$("$stanchly" --version)" || exit 2
if [ -n "${VERSION:-}" ] && [ "$VERSION" != "$built" ]; then
  echo "stanchly: this pipe runs stanchly ${built}; for ${VERSION}, use stanchly/stanchly-pipe:${VERSION}" >&2
  exit 2
fi
cd "${BITBUCKET_CLONE_DIR:-.}" || exit 2
ARGS="${ARGS:-}"
if [ "${JUNIT:-false}" = "true" ]; then
  # The pipe runs as uid 1000, not root, and the clone may be root's.
  if ! mkdir -p test-results 2>/dev/null || [ ! -w test-results ]; then
    echo "stanchly: this pipe runs as uid $(id -u) and cannot write test-results/ in the clone; create it writable first (mkdir -p test-results && chmod 777 test-results), or leave JUNIT unset" >&2
    exit 2
  fi
  # shellcheck disable=SC2086
  "$stanchly" check --junit ${ARGS} > test-results/stanchly.xml
else
  # shellcheck disable=SC2086
  "$stanchly" check ${ARGS}
fi
