#!/bin/sh
# Entrypoint of every image: no process in this container may write a memory core dump.
# Under WSL2 the kernel pipes each crash to /wsl-capture-crash, which writes it to the Windows
# temp folder with no size cap; a crashed Chromium once wrote 153 GB there and filled the disk.
# RLIMIT_CORE does not apply to piped dumps. coredump_filter 0 leaves only the ELF headers and
# thread registers, and it is inherited across fork and execve, so it covers every child too.
echo 0 > /proc/self/coredump_filter || { echo 'cannot disable core dumps' >&2; exit 1; }
exec "$@"
