#!/bin/sh
# 普段どおり起動した claude の出来事を、nrt のサーバーに知らせる。サーバーがいなければ、何も出さずに終わる
[ -z "${NRT_CLIENT:-}" ] || exit 0 # nrt claude で起動したものは、起動時のフックが知らせる
dir=$HOME/.local/state/nrt/plain
# 普段の claude を待たせないように、全体の時間も短く切る（$1 は秒数）。利用者の curl の設定は使わない
tell() { curl -q -sf -m "$1" --connect-timeout 1 --noproxy '*' -K "$dir/server" -H "x-nrt-pid: $PPID" --data-binary @- 2>/dev/null; }
if [ "${1:-}" = register ]; then
    # 後からサーバーが起動しても見つけられるように、自分の居場所を残す。親が claude なので、その番号を名前にする（hooks.json で exec を付けて、間にシェルが残らないようにしている。Linux の dash は残る）
    in=$(cat)
    (
        umask 077; mkdir -p "$dir" && {
            echo "cwd=$PWD"
            # 起動した時刻。src/terminals.mjs と同じ形にする
            if [ -r "/proc/$PPID/stat" ]; then echo "born=$(cat /proc/sys/kernel/random/boot_id):$(sed 's/.*) //' "/proc/$PPID/stat" | cut -d ' ' -f 20)"
            else echo "born=$(LC_ALL=C TZ=UTC ps -o lstart= -p "$PPID" | sed 's/^ *//; s/ *$//')"; fi
            printf '%s' "$in" | grep -o '"transcript_path":"[^"]*"' | head -n 1 | sed 's/^"transcript_path":"/transcript=/; s/"$//'
            env | grep -E '^(PATH|HOME|USER|SHELL|LANG|LC_ALL|TMPDIR|XDG_[A-Z_]+|NRT_HC|TMUX[A-Z_]*|(HERDR|HC|REX)_[A-Z_]+)='
        } >"$dir/.$PPID.new" && mv "$dir/.$PPID.new" "$dir/$PPID"
    ) 2>/dev/null
    [ -r "$dir/server" ] || exit 0
    printf '%s' "$in" | tell 3
elif [ -r "$dir/server" ]; then
    if [ "${1:-}" = wait ]; then
        # 許可の確認は、画面で答えるまで待つ。その前に、サーバーが固まっていないかを確かめる
        in=$(cat); echo '{}' | tell 2 && printf '%s' "$in" | tell 85
    else
        tell 3
    fi
fi
exit 0
