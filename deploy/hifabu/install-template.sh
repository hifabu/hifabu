#!/usr/bin/env bash
# Hifabu 正式版安装器。发布脚本把版本、地址和 SHA-256 嵌入这一行。
# HIFABU_INSTALL_HANDOFF lets the updater grant its lock after asset preparation.
HIFABU_RELEASE_MANIFEST=@HIFABU_RELEASE_MANIFEST@
INSTALL_PATH_DEFAULTS='@HIFABU_INSTALL_PATHS@'

# 整个脚本包在 main 里、最后一行才调用：下载被截断时不会执行半截脚本；
# 也避免子命令读 stdin 把管道里后面的脚本吃掉。
main() {
  set -euo pipefail

  # 兼容旧终端配置和旧版自动更新器。导出新名，子进程沿用相同值。
  legacy_env() {
    local name="$1" legacy="$2"
    if [ -z "${!name+x}" ] && [ -n "${!legacy+x}" ]; then
      printf '%s 已改名为 %s，请更新环境变量。\n' "$legacy" "$name" >&2
      export "$name=${!legacy}"
    fi
  }
  legacy_env HIFABU_HOME VK_HOME
  legacy_env HIFABU_PREFIX VERSEKIT_PREFIX
  legacy_env HIFABU_PORT VERSEKIT_PORT
  legacy_env HIFABU_SERVICE_LABEL VERSEKIT_SERVICE_LABEL
  legacy_env HIFABU_SERVICE_MANAGER VERSEKIT_SERVICE_MANAGER
  legacy_env HIFABU_APP_URL VERSEKIT_APP_URL
  legacy_env HIFABU_APP_SHA256 VERSEKIT_APP_SHA256
  legacy_env HIFABU_OFFLINE VERSEKIT_OFFLINE
  legacy_env HIFABU_NO_OPEN VERSEKIT_NO_OPEN
  legacy_env HIFABU_APP_COMMIT VERSEKIT_APP_COMMIT
  legacy_env HIFABU_UPDATE VERSEKIT_UPDATE

  # 下面这些是全局变量（不加 local）：EXIT trap 在 main 返回之后才触发，那时 local 已经没了。
  PREFIX=""
  local LEGACY=0
  local UPDATING=0; [ "${HIFABU_UPDATE:-}" = 1 ] && UPDATING=1
  if [ "${HIFABU_RELEASE_MANIFEST:0:1}" = @ ]; then
    LEGACY=1
  fi
  STEP="准备"
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/hifabu-install.XXXXXX")"
  HAD_APP=0 DONE=0 HELPER_STARTED=0 HELPER_PID="" FAIL_REASON=""
  META=""

  # ------------------------------------------------------------ 输出与失败处理
  say() { printf '▸ %s\n' "$*"; }
  die() { # die <原因> <怎么办>
    FAIL_REASON="$1"
    printf '\n✗ 安装失败 [install_failed]：在「%s」这一步\n  原因：%s\n  怎么办：%s\n' "$STEP" "$1" "$2" >&2
    exit 1
  }
  cleanup() {
    local code=$?
    if [ "$DONE" != 1 ]; then
      if [ "$code" = 0 ]; then code=1; fi
      if [ -z "$FAIL_REASON" ]; then
        printf '安装失败 [install_failed]：在「%s」这一步（退出码 %s）。\n' "$STEP" "$code" >&2
      fi
      if [ "$HELPER_STARTED" = 0 ] && [ "$HAD_APP" = 1 ] && [ "${HIFABU_UPDATE:-}" != 1 ]; then
        local reason="${FAIL_REASON:-「${STEP}」执行失败（退出码 ${code}）}"
        "$PREFIX/node/bin/node" --no-warnings --input-type=module -e '
          import { pathToFileURL } from "node:url";
          const [core, reason] = process.argv.slice(1);
          const { emit } = await import(pathToFileURL(core));
          emit({ type: "update.failed", severity: "warn",
            payload: { error_code: "install_update_failed", reason, message: "安装升级失败：" + reason } });
        ' "$PREFIX/app/packages/core/src/index.mjs" "$reason" ||
          printf '  写入升级失败事件未成功。\n' >&2
      fi
    fi
    rm -rf "$TMP"
    exit "$code"
  }
  trap cleanup EXIT
  interrupt() {
    trap '' INT TERM
    if [ -n "$HELPER_PID" ]; then
      kill -TERM "$HELPER_PID" 2>/dev/null || true
      wait "$HELPER_PID" || true
    fi
    exit 130
  }
  trap interrupt INT TERM

  # ------------------------------------------------------------ 平台
  STEP="检查系统"
  local OS ARCH PLATFORM
  case "$(uname -s)" in
    Darwin) OS=darwin ;;
    Linux) OS=linux ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT)
      die "检测到 Windows" "请在 Windows PowerShell 里运行：irm https://hifabu.com/download/install.ps1 | iex" ;;
    *) die "不支持这个系统：$(uname -s)" "目前只支持 macOS、Linux 和 Windows" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) ARCH=arm64 ;;
    x86_64|amd64) ARCH=x64 ;;
    *) die "不支持这个 CPU：$(uname -m)" "目前只支持 arm64 与 x86_64" ;;
  esac
  PLATFORM="$OS-$ARCH"
  for tool in curl tar; do
    command -v "$tool" >/dev/null 2>&1 || die "缺少系统自带工具 $tool" "先安装 $tool 再重新运行"
  done
  local SHA
  if command -v shasum >/dev/null 2>&1; then SHA="shasum -a 256"
  elif command -v sha256sum >/dev/null 2>&1; then SHA="sha256sum"
  else die "缺少 shasum / sha256sum，没法校验下载" "安装 coreutils 后重新运行"; fi

  # 终端是 tty 时显示 curl 进度条（stderr），否则（管道、CI、日志）静默，不刷屏。
  fetch() { # fetch <url> <输出文件>
    local url="$1" file="$2" attempt rc status
    local -a flags=(-fsSL)
    [ -t 2 ] && flags=(-fL --progress-bar)
    # 每次重新启动 curl，让 -C - 按当前文件长度计算续传位置。
    for attempt in 0 1 2 3 4 5; do
      if status="$(curl -q "${flags[@]}" --proto-redir '=https' --connect-timeout 15 \
          -C - --write-out '%{http_code}' -o "$file" -- "$url" </dev/null)"; then
        return 0
      else
        rc=$?
      fi
      # 镜像忽略 Range 或拒绝该偏移时，下次从头下载。
      if [ "$rc" = 33 ] || [ "$status" = 416 ]; then rm -f "$file"; fi
      if [ "$attempt" != 5 ]; then sleep 2; fi
    done
    rm -f "$file"
    die "下载失败：$url" "检查网络（需要能访问该地址）后重新运行；这条命令可以反复运行"
  }
  sha_of() { $SHA "$1" | awk '{print $1}'; }

  # 用户看得到的版本号 = <package.json 版本>+<短提交号>（ACC-update-06；JS 侧是 update.mjs 的 displayVersion）。
  version_label() { # version_label <版本> <40 位提交号或空>
    local c="${2:-}"
    if [ -n "$c" ]; then printf '%s+%s' "${1:-未知}" "$(printf '%s' "$c" | cut -c1-7)"; else printf '%s+未知提交' "${1:-未知}"; fi
  }
  STEP="解析安装目录"
  local LOGF BUILD LEGACY_BUILD
  if [ "$LEGACY" = 1 ]; then
    # A source update already has its private Node. Use the core resolver directly.
    local path_module="$(dirname "${BASH_SOURCE[0]}")/../../packages/core/src/home-paths.mjs"
    local bootstrap_prefix="${HIFABU_PREFIX:-}" bootstrap_node
    if [ -z "$bootstrap_prefix" ]; then
      local program_home legacy_program current_program
      program_home="$(CDPATH= cd -P . && CDPATH= cd -L -- "$HOME" && pwd -L)"
      legacy_program="$(sed -n 's/^const legacyProgram = "\([^"]*\)";$/\1/p' "$path_module")"
      current_program="$(sed -n 's/^const currentProgram = "\([^"]*\)";$/\1/p' "$path_module")"
      [ -n "$legacy_program" ] && [ -n "$current_program" ] ||
        die "旧更新程序的源码包缺少路径定义" "请使用正式版安装命令"
      bootstrap_prefix="$program_home/$legacy_program"
      [ -d "$bootstrap_prefix" ] || bootstrap_prefix="$program_home/$current_program"
    fi
    if ! bootstrap_node="$(CDPATH= cd -P . && CDPATH= cd -L -- "$bootstrap_prefix" && printf '%s/node/bin/node' "$PWD")" ||
      [ ! -x "$bootstrap_node" ]; then
      die "找不到旧安装的私有 Node" "请使用正式版安装命令"
    fi
    "$bootstrap_node" --no-warnings --input-type=module -e '
      import { basename } from "node:path";
      import { pathToFileURL } from "node:url";
      const { buildPaths, homePaths, programPaths } = await import(pathToFileURL(process.argv[1]));
      const { prefix, app } = programPaths(process.env, { runningApp: null });
      const { serviceMeta, log } = homePaths();
      for (const path of [prefix, serviceMeta, log, ...buildPaths(app).map((file) => basename(file))]) {
        process.stdout.write(path + "\0");
      }
    ' "$path_module" >"$TMP/home-paths" || die "无法读取安装目录" "检查目录权限和程序包"
  else
    # Use the core module's relative paths before the installer has a Node runtime.
    if ! printf '%s' "$INSTALL_PATH_DEFAULTS" | perl -MJSON::PP -MCwd=getcwd -MErrno=EACCES,ENOENT,EPERM -e '
      my ($home, $data_home, $explicit) = @ARGV;
      my $paths = decode_json(do { local $/; <STDIN> });
      sub absolute {
        my ($path) = @_;
        # Match node:path.resolve: collapse .. before probing any symlink on disk.
        if ($path !~ m{^/}) { $path = getcwd() . "/" . $path; }
        my @resolved;
        for my $part (split m{/+}, $path) {
          next if $part eq "" || $part eq ".";
          if ($part eq "..") { pop @resolved; }
          else { push @resolved, $part; }
        }
        return "/" . join("/", @resolved);
      }
      sub populated {
        my ($dir) = @_;
        if (!opendir(my $entries, $dir)) {
          return 0 if $! == ENOENT;
          return 1 if $! == EACCES || $! == EPERM;
          die "Cannot read $dir: $!\n";
        } else {
          return scalar grep { $_ ne "." && $_ ne ".." } readdir($entries);
        }
      }
      sub under { absolute(join("/", @_)) }
      $home = absolute($home);
      $data_home = absolute($data_home);
      my $legacy = $paths->{legacy};
      my $data = populated(under($data_home, $legacy->{config})) ||
        populated(under($data_home, $legacy->{state})) ? $legacy : $paths->{current};
      my $existing = under($home, $paths->{legacyProgram});
      my $prefix = length($explicit) ? absolute($explicit) :
        -d $existing ? $existing : under($home, $paths->{program});
      print join("\0", $prefix, under($data_home, $data->{serviceMeta}),
        under($data_home, $data->{log}), $paths->{build}, $paths->{legacyBuild}), "\0";
    ' "$HOME" "${HIFABU_HOME-$HOME}" "${HIFABU_PREFIX:-}" >"$TMP/home-paths"; then
      die "无法读取安装目录" "检查目录权限并重新下载安装脚本"
    fi
  fi
  {
    IFS= read -r -d '' PREFIX
    IFS= read -r -d '' META
    IFS= read -r -d '' LOGF
    IFS= read -r -d '' BUILD
    IFS= read -r -d '' LEGACY_BUILD
  } <"$TMP/home-paths"

  if [ -f "$PREFIX/app/package.json" ]; then HAD_APP=1; fi

  # 清单是发布脚本生成的 JSON，安装前还没有私有 Node，用系统 Perl 解析。
  manifest_fields() {
    printf '%s' "$HIFABU_RELEASE_MANIFEST" | perl -MJSON::PP -e '
      my ($platform, $test, @components) = @ARGV;
      my $m = decode_json(do { local $/; <STDIN> });
      die "清单格式错误\n" unless $m->{schema} eq "hifabu.release/1"
        && $m->{version} =~ /\A[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?\z/
        && $m->{commit} =~ /\A[0-9a-f]{40}\z/
        && $m->{node}{version} =~ /\Av[0-9]+\.[0-9]+\.[0-9]+\z/;
      print "$m->{version}\n$m->{commit}\n$m->{node}{version}\n";
      for my $file ($m->{app}, $m->{node}{files}{$platform},
        map { $m->{components}{$_}{files}{$platform} } @components) {
        die "清单缺少该平台的下载地址或 SHA-256\n" unless ref $file eq "HASH"
          && $file->{sha256} =~ /\A[0-9a-f]{64}\z/;
        my $url = $file->{url};
        die "清单中的下载地址必须使用 HTTPS\n" unless $url =~ m{\Ahttps://[^\s]+\z}
          || ($test eq "1" && $url =~ m{\A(?:http://127\.0\.0\.1:[0-9]+/|file:///)[^\s]+\z});
        print "$file->{url}\n$file->{sha256}\n";
      }
    ' "$PLATFORM" "${HIFABU_INSTALL_TEST:-}" "$@"
  }

  verified_download() {
    local url="$1" file="$2" want="$3" got attempt
    for attempt in 1 2; do
      fetch "$url" "$file"
      got="$(sha_of "$file")"
      if [ "$got" = "$want" ]; then return 0; fi
      rm -f "$file"
    done
    die "${url##*/} 的 SHA-256 校验不通过（锁定值 ${want}，实际 ${got}）" "重新下载该版本；持续失败请联系发布方"
  }

  local APP_URL APP_SHA APP_COMMIT RELEASE="" NODE_VERSION NODE_URL NODE_SHA
  local -a COMPONENTS=() COMPONENT_BINS=()
  local file url sum
  if [ "$LEGACY" = 1 ]; then
    STEP="检查旧更新程序"
    [ "$UPDATING" = 1 ] && [[ "${HIFABU_APP_URL:-}" = file:///* ]] &&
      [ "$HAD_APP" = 1 ] && [ -x "$PREFIX/node/bin/node" ] ||
      die "旧更新需要已有安装、私有 Node 与本地源码包" "请使用正式版安装命令"
    APP_URL="$HIFABU_APP_URL"
    APP_SHA="${HIFABU_APP_SHA256:-}"
    APP_COMMIT="${HIFABU_APP_COMMIT:-${HIFABU_SOURCE_COMMIT:-}}"
    say "旧更新程序提供了本地源码包，沿用现有 Node 和组件"
  else
    STEP="读取锁定清单"
    # 只升级已经装在该安装目录里的组件。
    for file in biliup lark-cli; do
      if [ -e "$PREFIX/bin/$file" ] || [ -L "$PREFIX/bin/$file" ]; then COMPONENTS+=("$file"); fi
    done
    if ! manifest_fields ${COMPONENTS[@]+"${COMPONENTS[@]}"} >"$TMP/fields"; then
      die "无法读取内嵌版本清单" "确认 Perl 与 JSON::PP 可用，并重新下载正式版安装脚本"
    fi
    {
      IFS= read -r RELEASE
      IFS= read -r APP_COMMIT
      IFS= read -r NODE_VERSION
      IFS= read -r APP_URL
      IFS= read -r APP_SHA
      IFS= read -r NODE_URL
      IFS= read -r NODE_SHA

      STEP="下载与校验 Node"
      say "下载 Node ${NODE_VERSION}……"
      verified_download "$NODE_URL" "$TMP/node.tar.gz" "$NODE_SHA"
      say "校验通过，解压 Node……"
      mkdir "$TMP/node-x"
      tar -xzf "$TMP/node.tar.gz" -C "$TMP/node-x" --strip-components=1 ||
        die "Node 解压失败" "检查磁盘空间并重新运行"
      [ "$("$TMP/node-x/bin/node" -v)" = "$NODE_VERSION" ] ||
        die "Node 包中 bin/node 版本不符或无法运行" "确认安装包与系统架构相符"

      for file in ${COMPONENTS[@]+"${COMPONENTS[@]}"}; do
        IFS= read -r url
        IFS= read -r sum
        STEP="下载与校验 $file"
        say "升级已安装的 ${file}……"
        verified_download "$url" "$TMP/$file.pkg" "$sum"
        mkdir "$TMP/$file-x"
        tar -xf "$TMP/$file.pkg" -C "$TMP/$file-x" ||
          die "$file 压缩包解压失败" "检查磁盘空间并重新运行"
        local binary
        binary="$(find "$TMP/$file-x" -type f -name "$file" -print -quit)"
        [ -n "$binary" ] || die "压缩包里没有 $file 可执行文件" "请联系发布方"
        COMPONENT_BINS+=("$binary")
      done
    } <"$TMP/fields"
  fi

  STEP="下载与校验 Hifabu 程序"
  say "准备 Hifabu 程序……"
  if [ -n "$APP_SHA" ]; then verified_download "$APP_URL" "$TMP/app.tar.gz" "$APP_SHA"
  else fetch "$APP_URL" "$TMP/app.tar.gz"; fi
  STEP="解压 Hifabu 程序"
  say "解压 Hifabu 程序……"
  mkdir "$TMP/app-x"
  tar -xzf "$TMP/app.tar.gz" -C "$TMP/app-x" --strip-components=1 ||
    die "Hifabu 程序包解压失败" "检查磁盘空间并重新运行"
  [ -f "$TMP/app-x/packages/cli/src/hifabu.mjs" ] && [ -f "$TMP/app-x/packages/cli/src/vk.mjs" ] && [ -f "$TMP/app-x/package.json" ] ||
    die "程序包缺少 Hifabu CLI 或 package.json" "重新下载安装包"
  local NEW_VERSION STAGED_NODE="$TMP/node-x/bin/node"
  if [ "$LEGACY" = 1 ]; then STAGED_NODE="$PREFIX/node/bin/node"; fi
  NEW_VERSION="$("$STAGED_NODE" -e '
    const { version } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) process.exit(1);
    console.log(version);
  ' "$TMP/app-x/package.json")" || die "程序包版本无效" "重新下载安装包"
  if [ "$LEGACY" = 1 ]; then
    [ -n "$APP_COMMIT" ] || APP_COMMIT="$(sed -n "s/^APP_COMMIT_STAMP='\([0-9a-f]\{40\}\)'.*/\1/p" "$TMP/app-x/install.sh" 2>/dev/null | head -1 || true)"
    if ! [[ "$APP_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then APP_COMMIT=""; fi
  else
    [ "$NEW_VERSION" = "$RELEASE" ] ||
      die "程序包版本 $NEW_VERSION 与锁定清单版本 $RELEASE 不符" "请联系发布方"
    # P1 嵌入时移除了 JSON 文件末尾的换行，写回时补上原来的换行。
    printf '%s\n' "$HIFABU_RELEASE_MANIFEST" >"$TMP/app-x/release-manifest.json"
  fi
  printf '{\n  "commit": "%s",\n  "version": "%s",\n  "release": "%s",\n  "installed_at": "%s"\n}\n' \
    "$APP_COMMIT" "$NEW_VERSION" "$RELEASE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$TMP/app-x/$BUILD"
  cp -p "$TMP/app-x/$BUILD" "$TMP/app-x/$LEGACY_BUILD"

  # The helper uses the verified Node and package to do the locked transaction.
  STEP="安装程序文件与后台服务"
  local HIFABU="$TMP/hifabu" NODE_STAGE="$TMP/node-x"
  if [ "$LEGACY" = 1 ]; then NODE_STAGE=""; fi
  cat >"$HIFABU.new" <<'EOF'
#!/bin/sh
if [ "${0##*/}" = vk ]; then printf '%s\n' 'vk 已改名为 hifabu' >&2; fi
bin="$(CDPATH= cd "$(dirname "$0")" && pwd -P)" || exit 1
PATH="$bin:$PATH"; export PATH
# 旧版更新程序回滚时不重写这份脚本，旧程序目录里只有 vk.mjs。
cli="$bin/../app/packages/cli/src/hifabu.mjs"
[ -f "$cli" ] || cli="$bin/../app/packages/cli/src/vk.mjs"
exec "$bin/../node/bin/node" --no-warnings "$cli" "$@"
EOF
  chmod +x "$HIFABU.new"
  mv "$HIFABU.new" "$HIFABU"
  ln -s hifabu "$TMP/vk"
  local -a BIN_ARGS=(bin/hifabu "$HIFABU" bin/vk "$TMP/vk")
  local index=0
  for file in ${COMPONENTS[@]+"${COMPONENTS[@]}"}; do
    chmod +x "${COMPONENT_BINS[$index]}"
    BIN_ARGS+=("bin/$file" "${COMPONENT_BINS[$index]}")
    index=$((index + 1))
  done
  HELPER_STARTED=1
  "$STAGED_NODE" --no-warnings --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [module, shellPid, app, node, result, ...pairs] = process.argv.slice(1);
    const bin = {};
    for (let i = 0; i < pairs.length; i += 2) bin[pairs[i]] = pairs[i+1];
    try {
      const { installPrepared } = await import(pathToFileURL(module));
      await installPrepared({ shellPid, app, node, bin, result });
    } catch (error) {
      console.error("原因：" + error.message);
      process.exitCode = 1;
    }
  ' "$TMP/app-x/packages/cli/src/service.mjs" "$$" "$TMP/app-x" "$NODE_STAGE" "$TMP/install-result" "${BIN_ARGS[@]}" &
  HELPER_PID=$!
  if ! wait "$HELPER_PID"; then
    HELPER_PID=""
    die "安装程序或后台服务失败，见上方原因" "检查安装与服务日志后重新运行"
  fi
  HELPER_PID=""
  local PORT OLD_VERSION OLD_COMMIT OLD_RELEASE
  perl -MJSON::PP -e '
    my $r = decode_json(do { local $/; <STDIN> });
    print join("\0", $r->{prefix}, $r->{port}, $r->{old}{version}, $r->{old}{commit} // "",
      $r->{oldRelease} // "", $r->{old}{fromInstall} ? 1 : 0), "\0";
  ' <"$TMP/install-result" >"$TMP/install-fields"
  {
    IFS= read -r -d '' PREFIX
    IFS= read -r -d '' PORT
    IFS= read -r -d '' OLD_VERSION
    IFS= read -r -d '' OLD_COMMIT
    IFS= read -r -d '' OLD_RELEASE
    IFS= read -r -d '' HAD_APP
  } <"$TMP/install-fields"
  export PATH="$PREFIX/bin:$PATH"

  # ------------------------------------------------------------ 5. PATH 与收尾
  STEP="配置 PATH"
  add_path_block() { # add_path_block <rc 文件>
    local rc="$1"
    mkdir -p "$(dirname "$rc")"
    if [ -f "$rc" ] && grep -qF -e '# >>> hifabu >>>' -e '# >>> versekit >>>' "$rc"; then return 0; fi
    {
      [ -s "$rc" ] && printf '\n'
      printf '# >>> hifabu >>>\n# 由 Hifabu 安装脚本添加；hifabu service uninstall 会删掉这一段\nexport PATH="%s/bin:$PATH"\n# <<< hifabu <<<\n' "$PREFIX"
    } >>"$rc"
  }
  local SHELL_NAME; SHELL_NAME="$(basename "${SHELL:-}")"
  local RC_FILE
  case "$SHELL_NAME" in
    zsh) RC_FILE="$HOME/.zshrc" ;;
    bash) if [ "$OS" = darwin ]; then RC_FILE="$HOME/.bash_profile"; else RC_FILE="$HOME/.bashrc"; fi ;;
    fish)
      RC_FILE=""
      [ "$UPDATING" = 1 ] || [ -f "$HOME/.config/fish/conf.d/versekit.fish" ] || { mkdir -p "$HOME/.config/fish/conf.d"
      printf '# 由 Hifabu 安装脚本添加；hifabu service uninstall 会删掉这个文件\nfish_add_path "%s/bin"\n' "$PREFIX" >"$HOME/.config/fish/conf.d/hifabu.fish"; }
      ;;
    *) RC_FILE="$HOME/.profile" ;;
  esac
  [ -z "$RC_FILE" ] || [ "$UPDATING" = 1 ] || add_path_block "$RC_FILE"

  STEP="打开控制台"
  local URL="http://127.0.0.1:$PORT"
  if [ "${HIFABU_NO_OPEN:-}" != 1 ] && [ "$UPDATING" != 1 ]; then
    (
      unset HIFABU_CHANGE_ID HIFABU_INSTALL_HANDOFF HIFABU_INSTALL_UPDATE_PID
      if [ "$OS" = darwin ]; then open "$URL" >/dev/null 2>&1 || true
      elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1 || true; fi
    )
  fi

  DONE=1
  local OLD_LABEL NEW_LABEL
  OLD_LABEL="$(version_label "$OLD_VERSION" "$OLD_COMMIT")"
  NEW_LABEL="${RELEASE:-$(version_label "$NEW_VERSION" "$APP_COMMIT")}"
  OLD_LABEL="${OLD_RELEASE:-$OLD_LABEL}"
  if [ "$HAD_APP" = 1 ] && [ -n "$APP_COMMIT" ] && [ "$OLD_COMMIT" = "$APP_COMMIT" ]; then
    say "已是最新（$(printf '%s' "$APP_COMMIT" | cut -c1-7)），重新装了一遍（数据、账号、登录都保留）"
  elif [ "$HAD_APP" = 1 ]; then say "已升级 ${OLD_LABEL} → ${NEW_LABEL}（数据、账号、登录都保留）"
  else say "已安装 ${NEW_LABEL}"; fi
  say "新开的终端里可以直接用 hifabu；日常管理：hifabu service status | restart | stop | uninstall"
  printf '装好了，控制台地址 %s，终端可以关了\n' "$URL"
}

main "$@"
