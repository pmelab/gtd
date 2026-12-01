git add -A || exit 1
git rm -q -r -f --ignore-unmatch -- .gtd/run || exit 1
gtd_sign_cfg=$(git config --type=bool --default=false commit.gpgSign) || exit 1
if [ "$gtd_sign_cfg" = true ]; then gtd_sign=-S; else gtd_sign=--no-gpg-sign; fi
gtd_head=$(git rev-parse --verify HEAD) || exit 1
gtd_tree=$(git write-tree) || exit 1
gtd_scratch=$(git rev-parse --git-path gtd-scratch-index) || exit 1
rm -f -- "$gtd_scratch"
(GIT_INDEX_FILE="$gtd_scratch"; export GIT_INDEX_FILE; git read-tree "$gtd_head" && git rm -r -q --cached --ignore-unmatch -- .gtd/run) || exit 1
gtd_pre_tree=$(GIT_INDEX_FILE="$gtd_scratch"; export GIT_INDEX_FILE; git write-tree) || exit 1
rm -f -- "$gtd_scratch"
gtd_kept=$(git commit-tree "$gtd_tree" -p "$gtd_head" -m 'gtd(agent): sample') || exit 1
git update-ref 'refs/gtd/kept/entry/step/'"$gtd_kept" "$gtd_kept" || exit 1
gtd_marker=$(printf '%s\nGtd-Kept: %s' 'gtd(agent): sample' "$gtd_kept")
if ! gtd_tip=$(git commit-tree "$gtd_sign" "$gtd_pre_tree" -p "$gtd_head" -m "$gtd_marker") || ! git update-ref -m 'commit: gtd(agent): sample' HEAD "$gtd_tip" "$gtd_head"; then
  git reset -q && git update-ref -d 'refs/gtd/kept/entry/step/'"$gtd_kept"
  exit 1
fi
git reset --hard HEAD
