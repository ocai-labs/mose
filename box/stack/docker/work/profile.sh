# Login shells in the work container (shell_run runs `bash -lc`): what pip --user and npm -g install into /work runs
# by name.
PATH="/work/.local/bin:/work/.npm-global/bin:$PATH"
export PATH
