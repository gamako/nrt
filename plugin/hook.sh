#!/bin/sh
# 普段どおり起動した claude の出来事を、nrt のサーバーに知らせる。サーバーがいなければ、何も出さずに終わる
[ -z "${NRT_CLIENT:-}" ] || exit 0 # nrt claude で起動したものは、起動時のフックが知らせる
dir=$HOME/.local/state/nrt/plain
if [ "${1:-}" = register ]; then
    # 後からサーバーが起動しても見つけられるように、自分の居場所を残す。親が claude なので、その番号を名前にする
    in=$(cat)
    (
        umask 077; mkdir -p "$dir" && {
            echo "cwd=$PWD"
            printf '%s' "$in" | grep -o '"transcript_path":"[^"]*"' | head -n 1 | sed 's/^"transcript_path":"/transcript=/; s/"$//'
            env | grep -E '^(PATH|HOME|USER|SHELL|LANG|LC_ALL|TMPDIR|XDG_[A-Z_]+|NRT_HC|TMUX[A-Z_]*|(HERDR|HC|REX)_[A-Z_]+)='
        } >"$dir/.$PPID.new" && mv "$dir/.$PPID.new" "$dir/$PPID"
    ) 2>/dev/null
    [ -r "$dir/server" ] || exit 0
    printf '%s' "$in" | curl -sf -K "$dir/server" --connect-timeout 1 -H "x-nrt-pid: $PPID" --data-binary @- 2>/dev/null
else
    [ -r "$dir/server" ] || exit 0
    curl -sf -K "$dir/server" --connect-timeout 1 -H "x-nrt-pid: $PPID" --data-binary @- 2>/dev/null
fi
exit 0
