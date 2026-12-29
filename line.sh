#!/bin/sh
# ステータスラインの文字を、そのまま出し、nrt の画面にも送る（nrt line）。サーバーがいなければ、出すだけで終わる
text=$(cat; echo x); text=${text%x}; printf '%s' "$text"
export LC_ALL=C
esc=$(printf '\033') bel=$(printf '\007')
# 色やリンクの記号を除いて、JSON にする
line=$(printf '%s' "$text" | sed -E "s/$esc\\][^$bel$esc]*($bel|$esc\\\\)//g; s/$esc\\[[0-9;:?]*[A-Za-z]//g" | tr '\t' ' ' | tr -d '\000-\011\013-\037\177' | sed 's/[\\"]/\\&/g' | awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }')
tell() { printf '{"hook_event_name":"StatusLine","line":"%s"}' "$line" | curl -q -sf -m 2 --connect-timeout 1 --noproxy '*' "$@" --data-binary @- >/dev/null 2>&1 & }
if [ -n "${NRT_CLIENT:-}" ]; then # nrt claude で起動したもの
    tell --unix-socket "$NRT_STATE/server.sock" -H @"$NRT_STATE/hook-header" -H "x-nrt-client: $NRT_CLIENT" http://localhost/hook
    exit 0
fi
dir=$HOME/.local/state/nrt/plain
[ -r "$dir/server" ] || exit 0
# 親をたどって、プラグインが登録した claude を見つける
pid=$PPID
while [ "${pid:-0}" -gt 1 ] && [ ! -e "$dir/$pid" ]; do pid=$(ps -o ppid= -p "$pid" | tr -d ' '); done
[ "${pid:-0}" -gt 1 ] || exit 0
tell -K "$dir/server" -H "x-nrt-pid: $pid"
exit 0
