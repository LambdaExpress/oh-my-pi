#!/bin/sh
set -e

# OMP Coding Agent Installer
# Usage: curl -fsSL https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.sh | sh
#        ... | sh -s -- --binary --ref code-1
#        ... | sh -s -- --uninstall
#
# Options:
#   --source       Build the fork from source with Bun (defaults to dev)
#   --binary       Always install prebuilt binary (the default)
#   --ref <ref>    Any tag/commit/branch in source mode; code-N or v<version>
#                  in binary mode
#   -r <ref>       Shorthand for --ref
#   --uninstall    Remove omp: the binary this script installs, or the bun/npm
#                  global package. Keeps omp's state directory (~/.omp)
#   --purge        Uninstall and also delete omp's state directory (~/.omp, or
#                  $HOME/$PI_CONFIG_DIR) without asking
#   --help, -h     Show these options without changing anything
#
# Default/code-N binaries come from the fork's GitHub Releases. Explicit
# v<version> refs or PI_BUILD_URL select the build service (default
# https://build.stencil.so). Both verify sha256 before replacing an install.
# Every downloaded asset must match the host asset name and exact byte size.

usage() {
    cat <<'EOF'
Usage: sh install.sh [--source | --binary] [--ref <ref>]
       sh install.sh --uninstall
       sh install.sh --purge

  --source       Build LambdaExpress/oh-my-pi from source with Bun (default ref: dev)
                 Requires Git and the native build toolchain; installs Bun if needed
  --binary       Install the latest fork code-N binary (default)
  --ref, -r      Source tag/commit/branch, or binary code-N / v<version> release
  --uninstall    Remove installer/bun/npm installs; retain sessions and settings
  --purge        Uninstall and explicitly delete omp's state
  --help, -h     Show help without installing or uninstalling

PI_INSTALL_DIR selects the binary destination. PI_BUILD_URL explicitly selects
the build service; otherwise code-N binaries come from the fork's GitHub Releases.
EOF
}

REPO="LambdaExpress/oh-my-pi"
PACKAGE="@oh-my-pi/pi-coding-agent"
INSTALL_DIR="${PI_INSTALL_DIR:-$HOME/.local/bin}"
BUILD_URL="${PI_BUILD_URL:-https://build.stencil.so}"
while [ "${BUILD_URL%/}" != "$BUILD_URL" ]; do
    BUILD_URL="${BUILD_URL%/}"
done
MIN_BUN_VERSION="1.4.4"
TMP_DIR=""
NEW_PATH=""
BACKUP_PATH=""
TARGET_PATH=""
SMOKE_DIR=""

# Parse arguments
MODE=""
REF=""
UNINSTALL=""
PURGE=""
while [ $# -gt 0 ]; do
    case "$1" in
        --source)
            if [ "$MODE" = "binary" ]; then
                echo "--source and --binary do not combine"
                exit 1
            fi
            MODE="source"
            shift
            ;;
        --binary)
            if [ "$MODE" = "source" ]; then
                echo "--source and --binary do not combine"
                exit 1
            fi
            MODE="binary"
            shift
            ;;
        --ref)
            shift
            case "${1:-}" in
                ""|-*) echo "Missing value for --ref"; exit 1 ;;
            esac
            REF="$1"
            shift
            ;;
        --ref=*)
            REF="${1#*=}"
            case "$REF" in
                ""|-*) echo "Missing or invalid value for --ref"; exit 1 ;;
            esac
            shift
            ;;
        --uninstall)
            UNINSTALL=1
            shift
            ;;
        --purge)
            UNINSTALL=1
            PURGE=1
            shift
            ;;
        -r)
            shift
            case "${1:-}" in
                ""|-*) echo "Missing value for -r"; exit 1 ;;
            esac
            REF="$1"
            shift
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

if [ -n "$UNINSTALL" ] && { [ -n "$MODE" ] || [ -n "$REF" ]; }; then
    echo "--uninstall and --purge do not combine with --source, --binary or --ref"
    exit 1
fi

# Never let an existing Bun route the default through upstream npm.
if [ -z "$MODE" ]; then
    MODE="binary"
fi
if [ "$MODE" = "source" ] && [ -z "$REF" ]; then
    REF="dev"
fi

# Keep the fork's binary takeover, but never infer an uninstall target from
# PATH or overwrite another package manager's symlink.
if [ -z "$UNINSTALL" ] && [ -z "${PI_INSTALL_DIR:-}" ]; then
    EXISTING_OMP="$(command -v omp 2>/dev/null || true)"
    case "$EXISTING_OMP" in
        /*)
            if [ -f "$EXISTING_OMP" ] && ! [ -L "$EXISTING_OMP" ]; then
                EXISTING_DIR="$(dirname "$EXISTING_OMP")"
                if [ -w "$EXISTING_DIR" ]; then INSTALL_DIR="$EXISTING_DIR"; fi
            fi
            ;;
    esac
fi

# Check if bun is available
has_bun() {
    command -v bun >/dev/null 2>&1
}

# Normalized host architecture, including native Apple Silicon under Rosetta.
host_arch() {
    if [ "$(uname -s)" = "Darwin" ]; then
        if [ "$(sysctl -in hw.optional.arm64 2>/dev/null || /usr/sbin/sysctl -in hw.optional.arm64 2>/dev/null)" = "1" ]; then
            echo "arm64"
        else
            echo "x64"
        fi
        return
    fi
    case "$(uname -m)" in
        x86_64|amd64)  echo "x64" ;;
        arm64|aarch64) echo "arm64" ;;
        *)             uname -m ;;
    esac
}

bun_arch() {
    bun -e 'process.stdout.write(process.arch)' 2>/dev/null
}

bun_arch_matches_host() {
    if ! ba="$(bun_arch)" || [ -z "$ba" ]; then return 1; fi
    [ "$ba" = "$(host_arch)" ]
}

version_ge() {
    current="$1"
    minimum="$2"
    current_major="${current%%.*}"
    current_rest="${current#*.}"
    current_minor="${current_rest%%.*}"
    current_patch="${current_rest#*.}"
    current_patch="${current_patch%%.*}"
    minimum_major="${minimum%%.*}"
    minimum_rest="${minimum#*.}"
    minimum_minor="${minimum_rest%%.*}"
    minimum_patch="${minimum_rest#*.}"
    minimum_patch="${minimum_patch%%.*}"
    if [ "$current_major" -ne "$minimum_major" ]; then
        [ "$current_major" -gt "$minimum_major" ]
        return $?
    fi
    if [ "$current_minor" -ne "$minimum_minor" ]; then
        [ "$current_minor" -gt "$minimum_minor" ]
        return $?
    fi
    [ "$current_patch" -ge "$minimum_patch" ]
}

require_bun_version() {
    version_raw=$(bun --version 2>/dev/null || true)
    if [ -z "$version_raw" ]; then
        echo "Failed to read bun version"
        exit 1
    fi
    version_clean=${version_raw%%-*}
    if ! version_ge "$version_clean" "$MIN_BUN_VERSION"; then
        echo "Bun ${MIN_BUN_VERSION} or newer is required. Current version: ${version_clean}"
        echo "Upgrade Bun at https://bun.sh/docs/installation"
        exit 1
    fi
}

has_git() {
    command -v git >/dev/null 2>&1
}

install_bun() {
    echo "Installing bun..."
    if command -v bash >/dev/null 2>&1; then
        curl -fsSL https://bun.sh/install | bash
    else
        echo "bash not found; attempting install with sh..."
        curl -fsSL https://bun.sh/install | sh
    fi
    export BUN_INSTALL="$HOME/.bun"
    export PATH="$BUN_INSTALL/bin:$PATH"
    require_bun_version
}

has_git_lfs() {
    command -v git-lfs >/dev/null 2>&1
}

cleanup_install() {
    if [ -n "${NEW_PATH:-}" ]; then rm -f "$NEW_PATH"; fi
    if [ -n "${BACKUP_PATH:-}" ] && path_exists "$BACKUP_PATH" && ! path_exists "$TARGET_PATH"; then
        mv "$BACKUP_PATH" "$TARGET_PATH"
    fi
    if [ -n "${SMOKE_DIR:-}" ]; then rm -rf "$SMOKE_DIR"; fi
    if [ -n "${TMP_DIR:-}" ]; then rm -rf "$TMP_DIR"; fi
}

install_from_source() {
    echo "Building ${REPO} at ${REF}..."
    if ! has_git; then
        echo "git is required when installing from source"
        exit 1
    fi
    TMP_DIR="$(mktemp -d)"
    trap cleanup_install EXIT
    if git clone --depth 1 --branch "$REF" "https://github.com/${REPO}.git" "$TMP_DIR" >/dev/null 2>&1; then
        :
    else
        git clone "https://github.com/${REPO}.git" "$TMP_DIR"
        (cd "$TMP_DIR" && git checkout "$REF")
    fi
    if has_git_lfs; then
        (cd "$TMP_DIR" && git lfs pull) || {
            echo "Failed to pull Git LFS files"
            exit 1
        }
    fi
    if [ ! -f "$TMP_DIR/package.json" ] || [ ! -f "$TMP_DIR/packages/coding-agent/src/cli.ts" ] ||
        [ ! -f "$TMP_DIR/packages/coding-agent/scripts/build-binary.ts" ]; then
        echo "Expected a buildable coding-agent workspace at ${TMP_DIR}"
        exit 1
    fi
    (cd "$TMP_DIR" && bun install) || {
        echo "Failed to install source workspace dependencies"
        exit 1
    }
    (cd "$TMP_DIR" && bun run build:native) || {
        echo "Failed to build the native addon; install the native toolchain and re-run"
        exit 1
    }
    (cd "$TMP_DIR" && CROSS_TARGET= OMP_RELEASE_CODE=dev OMP_BINARY_OUTFILE="$TMP_DIR/packages/coding-agent/dist/omp" \
        bun --cwd=packages/coding-agent run build) || {
        echo "Failed to build omp from source"
        exit 1
    }
    BUILT_PATH="$TMP_DIR/packages/coding-agent/dist/omp"
    if [ ! -f "$BUILT_PATH" ]; then
        echo "Source build did not produce ${BUILT_PATH}"
        exit 1
    fi
    VERSION="$(cd "$TMP_DIR" && bun -p "require('./packages/coding-agent/package.json').version")"
    RELEASE_CODE=dev
    PLATFORM="$(uname -s)"
    prepare_destination
    cp "$BUILT_PATH" "$NEW_PATH"
    chmod +x "$NEW_PATH"
    activate_binary
}

# String field in one-line JSON; escaped quotes cannot fake a key.
json_string() {
    sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

# Select the answer's top-level file, not another target in build.files[].
json_file_object() {
    sed -n 's/.*"file"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p'
}

# Match the service's positive safe-integer JSON number contract.
json_file_size() {
    sed -n 's/.*"size"[[:space:]]*:[[:space:]]*\([^,}]*\).*/\1/p' | LC_ALL=C awk '
        {
            gsub(/^[[:space:]]+|[[:space:]]+$/, "")
            if ($0 !~ /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/) exit
            size = $0 + 0
            if (size > 0 && size <= 9007199254740991 && size == int(size)) printf "%.0f\n", size
        }
    '
}

# Emit complete objects in a JSON array, honoring quoted braces and nested
# uploader metadata. An empty field selects the release-list root array.
json_array_objects() {
    awk -v field="$1" '
        {
            for (i = 1; i <= length($0); i++) {
                c = substr($0, i, 1)
                if (!collect && !quoted) {
                    if (field == "" && c == "[") {
                        collect = 1
                        continue
                    }
                    key = "\"" field "\""
                    if (field != "" && root_depth == 1 && substr($0, i, length(key)) == key) {
                        j = i + length(key)
                        while (substr($0, j, 1) ~ /[[:space:]]/) j++
                        if (substr($0, j, 1) == ":") {
                            j++
                            while (substr($0, j, 1) ~ /[[:space:]]/) j++
                            if (substr($0, j, 1) == "[") {
                                collect = 1
                                i = j
                                continue
                            }
                        }
                    }
                }
                if (collect && depth > 0) object = object c
                if (quoted) {
                    if (escaped) escaped = 0
                    else if (c == "\\") escaped = 1
                    else if (c == "\"") quoted = 0
                    continue
                }
                if (c == "\"") quoted = 1
                else if (collect) {
                    if (c == "{") {
                        if (depth++ == 0) object = "{"
                    } else if (c == "}" && --depth == 0) {
                        print object
                        object = ""
                    } else if (c == "]" && depth == 0) exit
                } else if (c == "{") root_depth++
                else if (c == "}") root_depth--
            }
        }
    '
}

json_boolean() {
    sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([^,}]*\).*/\1/p" | tr -d '[:space:]'
}

valid_code_tag() {
    printf '%s\n' "$1" | LC_ALL=C awk '
        /^code-[1-9][0-9]*$/ { if (substr($0, 6) + 0 <= 9007199254740991) valid = 1 }
        END { exit !valid }
    '
}

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d ' ' -f 1
    else
        shasum -a 256 "$1" | cut -d ' ' -f 1
    fi
}

prepare_destination() {
    mkdir -p "$INSTALL_DIR"
    INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd -P)"
    TARGET_PATH="${INSTALL_DIR}/omp"
    if [ -d "$TARGET_PATH" ]; then
        echo "Refusing to replace directory ${TARGET_PATH}"
        exit 1
    fi
    ATTEMPT="$(date +%s).$$"
    NEW_PATH="${TARGET_PATH}.${ATTEMPT}.new"
    BACKUP_PATH="${TARGET_PATH}.${ATTEMPT}.bak"
    trap cleanup_install EXIT
}

# Both source and release installs exercise the staged artifact, including
# its embedded native loader, before touching the previous installation.
activate_binary() {
    if ! SMOKE_OUTPUT="$("$NEW_PATH" --version 2>&1)"; then
        echo ""
        echo "✗ Prepared omp cannot start:"
        printf '%s\n' "$SMOKE_OUTPUT" | sed 's/^/    /'
        if [ "$PLATFORM" = "linux-musl" ]; then
            echo "The musl build needs libstdc++/libgcc. Install those runtime packages and re-run."
            if command -v apk >/dev/null 2>&1; then echo "    apk add libstdc++ libgcc"; fi
        fi
        exit 1
    fi
    if ! printf '%s\n' "$SMOKE_OUTPUT" | grep -Eq '^omp/[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'; then
        echo "Prepared executable does not identify itself as omp: $SMOKE_OUTPUT"
        exit 1
    fi
    REPORTED_VERSION="${SMOKE_OUTPUT#omp/}"
    REPORTED_VERSION="${REPORTED_VERSION%+code.*}"
    if [ -n "$VERSION" ] && [ "$REPORTED_VERSION" != "$VERSION" ]; then
        echo "Prepared omp reports version ${REPORTED_VERSION}, expected ${VERSION}"
        exit 1
    fi
    if [ -n "$RELEASE_CODE" ] && ! printf '%s\n' "$SMOKE_OUTPUT" | grep -q "+code\.${RELEASE_CODE}$"; then
        echo "Prepared omp reports an unexpected release code: $SMOKE_OUTPUT"
        exit 1
    fi
    SMOKE_DIR="$(mktemp -d)"
    mkdir -p "$SMOKE_DIR/home" "$SMOKE_DIR/tmp"
    if ! RUNTIME_OUTPUT="$(cd "$SMOKE_DIR/home" && \
        HOME="$SMOKE_DIR/home" USERPROFILE="$SMOKE_DIR/home" PI_CONFIG_DIR=.omp \
        PI_CODING_AGENT_DIR="$SMOKE_DIR/agent" PI_NATIVES_DIR="$SMOKE_DIR/natives" \
        OMP_PROFILE= PI_PROFILE= OMP_WORKTREE_DIR="$SMOKE_DIR/worktrees" \
        OMP_GITHUB_CACHE_DB= OMP_COMMIT_CACHE_DB= OMP_JUDGMENT_CACHE_DB= OMP_AUTH_BROKER_SNAPSHOT_CACHE= \
        LOCALAPPDATA="$SMOKE_DIR/local" APPDATA="$SMOKE_DIR/roaming" \
        TMPDIR="$SMOKE_DIR/tmp" TEMP="$SMOKE_DIR/tmp" TMP="$SMOKE_DIR/tmp" \
        XDG_CONFIG_HOME="$SMOKE_DIR/config" XDG_DATA_HOME="$SMOKE_DIR/data" \
        XDG_STATE_HOME="$SMOKE_DIR/state" XDG_CACHE_HOME="$SMOKE_DIR/cache" \
        "$NEW_PATH" --smoke-test 2>&1)"; then
        echo "Prepared omp failed its embedded native/runtime smoke test:"
        printf '%s\n' "$RUNTIME_OUTPUT" | sed 's/^/    /'
        if [ "$PLATFORM" = "linux-musl" ]; then
            echo "Install the libstdc++ and libgcc runtime packages, then re-run."
        fi
        exit 1
    fi
    rm -rf "$SMOKE_DIR"
    SMOKE_DIR=""
    HAD_BACKUP=0
    if path_exists "$TARGET_PATH"; then
        mv "$TARGET_PATH" "$BACKUP_PATH"
        HAD_BACKUP=1
    fi
    if ! mv "$NEW_PATH" "$TARGET_PATH"; then
        if [ "$HAD_BACKUP" -eq 1 ]; then mv "$BACKUP_PATH" "$TARGET_PATH"; fi
        exit 1
    fi
    if [ "$HAD_BACKUP" -eq 1 ]; then rm -f "$BACKUP_PATH"; fi
    echo ""
    echo "✓ Installed ${SMOKE_OUTPUT} to $TARGET_PATH"
    hash -r 2>/dev/null || true
    ACTIVE_OMP="$(command -v omp 2>/dev/null || true)"
    if [ -n "$ACTIVE_OMP" ]; then
        if ! [ "$ACTIVE_OMP" -ef "$TARGET_PATH" ]; then
            echo "'omp' still resolves to ${ACTIVE_OMP}; remove that install or put ${INSTALL_DIR} ahead of it on PATH."
        else
            echo "Run 'omp' to get started!"
        fi
        return
    fi
    case ":$PATH:" in
        *":$INSTALL_DIR:"*) echo "Run 'omp' to get started!" ;;
        *) print_path_hint ;;
    esac
}

install_binary() {
    if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
        echo "sha256sum or shasum is required to verify the downloaded binary"
        exit 1
    fi
    OS="$(uname -s)"
    ARCH="$(host_arch)"
    case "$OS" in
        Linux)  PLATFORM="linux" ;;
        Darwin) PLATFORM="darwin" ;;
        *)      echo "Unsupported OS: $OS"; exit 1 ;;
    esac
    case "$ARCH" in
        x64|arm64) ;;
        *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
    esac
    if [ "$PLATFORM" = "linux" ]; then
        if [ -f /etc/alpine-release ] || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then
            PLATFORM="linux-musl"
        fi
    fi
    BINARY="omp-${PLATFORM}-${ARCH}"

    USE_BUILD_SERVICE=false
    case "$REF" in
        code-*) ;;
        v*) USE_BUILD_SERVICE=true ;;
        "") if [ -n "${PI_BUILD_URL:-}" ]; then USE_BUILD_SERVICE=true; fi ;;
        *)
            echo "Binary installs take a release tag (code-N or v<version>) for --ref, got: $REF"
            echo "For branch/commit installs, use --source with --ref."
            exit 1
            ;;
    esac
    RELEASE_CODE=""
    EXPECTED_SIZE=""
    if [ "$USE_BUILD_SERVICE" = true ]; then
        SERVICE_PLATFORM="$PLATFORM"
        if [ "$SERVICE_PLATFORM" = "darwin" ]; then SERVICE_PLATFORM="macos"; fi
        TARGET_ARCH="$ARCH"
        if [ "$TARGET_ARCH" = "x64" ]; then TARGET_ARCH="x86_64"; fi
        TARGET="${SERVICE_PLATFORM}-${TARGET_ARCH}"
        if [ -n "$REF" ]; then
            if ! printf '%s\n' "$REF" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
                echo "Binary installs take a release tag (v<version>) for --ref, got: $REF"
                echo "For branch/commit installs, use --source with --ref."
                exit 1
            fi
            echo "Fetching omp ${REF#v}..."
            API_URL="${BUILD_URL}/api/products/omp/versions/${REF#v}/${TARGET}"
        else
            echo "Fetching latest release..."
            API_URL="${BUILD_URL}/api/products/omp/latest/${TARGET}?channel=stable"
        fi
        if ! BUILD_JSON=$(curl -fsSL --connect-timeout 10 --max-time 60 "$API_URL"); then
            echo "Failed to resolve an omp build for ${TARGET} from ${API_URL}"
            exit 1
        fi
        BUILD_JSON=$(printf '%s' "$BUILD_JSON" | tr -d '\r\n')
        VERSION=$(printf '%s\n' "$BUILD_JSON" | json_string version)
        FILE_JSON=$(printf '%s\n' "$BUILD_JSON" | json_file_object)
        ANSWERED_BINARY=$(printf '%s\n' "$FILE_JSON" | json_string name)
        EXPECTED_SIZE=$(printf '%s\n' "$FILE_JSON" | json_file_size)
        EXPECTED_SHA256=$(printf '%s\n' "$FILE_JSON" | json_string sha256 | tr 'A-F' 'a-f')
        # Go escapes ampersands in presigned URLs as \u0026.
        DOWNLOAD_URL=$(printf '%s\n' "$BUILD_JSON" | json_string download | sed 's/\\u0026/\&/g')
        if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || [ -z "$DOWNLOAD_URL" ]; then
            echo "Unexpected answer from ${API_URL}"
            exit 1
        fi
        if [ "$ANSWERED_BINARY" != "$BINARY" ]; then
            echo "Answered file ${ANSWERED_BINARY} is not ${BINARY}"
            exit 1
        fi
        if [ -z "$EXPECTED_SIZE" ]; then
            echo "Missing or invalid size for ${BINARY}"
            exit 1
        fi
    else
        if [ -n "$REF" ]; then
            LATEST="$REF"
        else
            echo "Fetching latest code release..."
            RELEASES_JSON=$(curl -fsSL --connect-timeout 10 --max-time 60 "https://api.github.com/repos/${REPO}/releases?per_page=100")
            LATEST=$(printf '%s\n' "$RELEASES_JSON" | tr -d '\r\n' | json_array_objects "" \
                | while IFS= read -r release; do
                    [ "$(printf '%s\n' "$release" | json_boolean draft)" = false ] || continue
                    [ "$(printf '%s\n' "$release" | json_boolean prerelease)" = false ] || continue
                    tag="$(printf '%s\n' "$release" | json_string tag_name)"
                    if valid_code_tag "$tag"; then printf '%s\n' "$tag"; fi
                done \
                | sort -t- -k2,2nr \
                | sed -n '1p')
        fi
        if ! valid_code_tag "$LATEST"; then
            echo "Failed to find a valid code-N release tag"
            echo "For branch/commit installs, use --source with --ref."
            exit 1
        fi
        RELEASE_CODE="${LATEST#code-}"
        if ! RELEASE_JSON=$(curl -fsSL --connect-timeout 10 --max-time 60 "https://api.github.com/repos/${REPO}/releases/tags/${LATEST}"); then
            echo "Release tag not found: $LATEST"
            exit 1
        fi
        RELEASE_JSON=$(printf '%s\n' "$RELEASE_JSON" | tr -d '\r\n')
        if [ "$(printf '%s\n' "$RELEASE_JSON" | json_string tag_name)" != "$LATEST" ] ||
            [ "$(printf '%s\n' "$RELEASE_JSON" | json_boolean draft)" != false ] ||
            [ "$(printf '%s\n' "$RELEASE_JSON" | json_boolean prerelease)" != false ]; then
            echo "Unexpected or unpublished fork release for ${LATEST}"
            exit 1
        fi
        ASSET_JSON=$(printf '%s\n' "$RELEASE_JSON" | json_array_objects assets | while IFS= read -r asset; do
            if [ "$(printf '%s\n' "$asset" | json_string name)" = "$BINARY" ]; then printf '%s\n' "$asset"; fi
        done)
        case "$ASSET_JSON" in
            ""|*'
'*) echo "Expected exactly one ${BINARY} asset in ${LATEST}"; exit 1 ;;
        esac
        EXPECTED_SIZE=$(printf '%s\n' "$ASSET_JSON" | json_file_size)
        DOWNLOAD_URL=$(printf '%s\n' "$ASSET_JSON" | json_string browser_download_url)
        if [ -z "$EXPECTED_SIZE" ] || [ "$DOWNLOAD_URL" != "https://github.com/${REPO}/releases/download/${LATEST}/${BINARY}" ]; then
            echo "Unexpected size or download identity for ${BINARY} in ${LATEST}"
            exit 1
        fi
        VERSION=""
        # Code releases publish complete digests in their Release body.
        CHECKSUMS=$(printf '%s\n' "$RELEASE_JSON" | json_string body | sed 's/\\r//g; s/\\n/\
/g')
        EXPECTED_SHA256=$(printf '%s\n' "$CHECKSUMS" | while read -r digest asset; do
            if [ "$asset" = "$BINARY" ]; then printf '%s\n' "$digest"; fi
        done | tr 'A-F' 'a-f')
    fi
    if ! printf '%s\n' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$' || [ "${#EXPECTED_SHA256}" -ne 64 ]; then
        echo "Missing or invalid SHA256 for ${BINARY}"
        exit 1
    fi
    echo "Using release: ${LATEST:-$VERSION}"

    prepare_destination
    echo "Downloading ${BINARY}..."
    curl -fsSL --connect-timeout 10 --speed-limit 1024 --speed-time 30 "$DOWNLOAD_URL" -o "$NEW_PATH"
    if [ -n "$EXPECTED_SIZE" ]; then
        ACTUAL_SIZE=$(wc -c < "$NEW_PATH" | tr -d '[:space:]')
        if [ "$ACTUAL_SIZE" != "$EXPECTED_SIZE" ]; then
            echo "Size mismatch for ${BINARY}: expected ${EXPECTED_SIZE} bytes, got ${ACTUAL_SIZE}"
            exit 1
        fi
    fi
    ACTUAL_SHA256="$(sha256_of "$NEW_PATH")"
    if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
        echo "Checksum mismatch for ${BINARY}: expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256}"
        exit 1
    fi
    chmod +x "$NEW_PATH"
    activate_binary
}

# Print $1 in single quotes, so POSIX shells read it literally.
sh_quote() {
    printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Print $1 in double quotes, so fish reads it literally. fish expands only $
# inside them and treats \ as an escape, so escape \, " and $.
fish_quote() {
    printf '"%s"' "$(printf '%s' "$1" | sed 's/[\\"$]/\\&/g')"
}

# Print path $1 for the user to paste: ~/<rest> when it is in the home
# directory and has no characters a shell treats specially, otherwise quoted
# with the quoting function $2.
display_path() {
    case "$1" in
        "$HOME"/*)
            rest="${1#"$HOME"/}"
            case "$rest" in
                *[!A-Za-z0-9._/+-]*) ;;
                *)
                    printf '%s/%s' "~" "$rest"
                    return
                    ;;
            esac
            ;;
    esac
    "$2" "$1"
}

# Tell the user that INSTALL_DIR is not on PATH and print one command, for
# their login shell, that adds it to the shell's startup file and loads it.
print_path_hint() {
    # The startup file each shell reads, and the command that loads it into
    # the current shell. fish needs no file: fish_add_path saves the change.
    rc_file=""
    load_cmd="source"
    case "$(basename "${SHELL:-sh}")" in
        zsh) rc_file="${ZDOTDIR:-$HOME}/.zshrc" ;;
        bash)
            if [ "$(uname -s)" = "Darwin" ]; then
                # Terminals on macOS start bash as a login shell, which reads
                # only the first of these files that exists. Creating
                # ~/.bash_profile would hide an existing ~/.profile.
                rc_file="$HOME/.bash_profile"
                for login_file in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
                    if [ -f "$login_file" ]; then
                        rc_file="$login_file"
                        break
                    fi
                done
            else
                rc_file="$HOME/.bashrc"
            fi
            ;;
        fish) ;;
        *)
            rc_file="$HOME/.profile"
            load_cmd="."
            ;;
    esac

    if [ -z "$rc_file" ]; then
        path_cmd="fish_add_path $(display_path "$INSTALL_DIR" fish_quote)"
    else
        # Write $HOME instead of the expanded home directory so the line stays
        # correct if the home directory moves. The startup file reads the path
        # inside double quotes, so escape the characters those quotes expand.
        case "$INSTALL_DIR" in
            "$HOME"/*) dir_base="\$HOME/" dir_rest="${INSTALL_DIR#"$HOME"/}" ;;
            *) dir_base="" dir_rest="$INSTALL_DIR" ;;
        esac
        dir_rest="$(printf '%s' "$dir_rest" | sed 's/[\\"$`]/\\&/g')"
        rc_line="export PATH=\"${dir_base}${dir_rest}:\$PATH\""
        # zsh's and dash's echo turn backslashes into escape sequences.
        case "$rc_line" in
            *\\*) write_cmd="printf '%s\\n'" ;;
            *) write_cmd="echo" ;;
        esac
        rc_shown="$(display_path "$rc_file" sh_quote)"
        path_cmd="${write_cmd} $(sh_quote "$rc_line") >> ${rc_shown} && ${load_cmd} ${rc_shown}"
    fi

    # printf, not echo: the echo of macOS /bin/sh turns \n in a path into a
    # line break.
    printf '\n%s is not in your PATH. To add it, run:\n\n' "$INSTALL_DIR"
    printf '  %s\n\n' "$path_cmd"
    echo "Then run 'omp' to get started!"
}

# True when $1 exists, including as a dangling symlink.
path_exists() {
    [ -e "$1" ] || [ -L "$1" ]
}

# Remove file or directory $1, saying so.
remove_path() {
    echo "Removing $1"
    rm -rf -- "$1"
}

# Remove what an update can leave beside launcher $1: omp's self-update
# temporaries and backups (<name>.<timestamp>.<pid>[.<seq>].bak|.new|.patch,
# legacy <name>.bak and <name>.new) and this script's .omp.download.<pid>.
remove_update_leftovers() {
    dir="$(dirname "$1")"
    base="$(basename "$1")"
    for leftover in "$dir/$base".* "$dir"/.omp.download.*; do
        path_exists "$leftover" || continue
        [ -f "$leftover" ] || [ -L "$leftover" ] || continue
        case "$leftover" in
            "$dir/.omp.download."*)
                rest="${leftover#"$dir/.omp.download."}"
                case "$rest" in
                    ""|*[!0-9]*) continue ;;
                esac
                ;;
            *)
                rest="${leftover#"$dir/$base".}"
                case "$rest" in
                    bak|new) ;;
                    *.bak|*.new|*.patch)
                        case "${rest%.*}" in
                            ""|*[!0-9.]*) continue ;;
                        esac
                        ;;
                    *) continue ;;
                esac
                ;;
        esac
        remove_path "$leftover"
    done
}

# After a package manager removed omp, a regular file still at launcher path $1
# is the standalone binary omp's self-update wrote over the manager's symlink.
# The managers' own launchers are symlinks, which they remove themselves.
remove_taken_over_launcher() {
    if [ -f "$1" ] && ! [ -L "$1" ]; then
        remove_path "$1"
    fi
    remove_update_leftovers "$1"
}

# Bun's executable, also when ~/.bun/bin is not on this shell's PATH.
bun_executable() {
    if has_bun; then
        command -v bun
    elif [ -x "${BUN_INSTALL:-$HOME/.bun}/bin/bun" ]; then
        echo "${BUN_INSTALL:-$HOME/.bun}/bin/bun"
    fi
}

# Remove the bun global package (what --source installs). Returns 1 when it is
# not installed.
uninstall_bun_package() {
    bun_root="${BUN_INSTALL:-$HOME/.bun}"
    bun_global="${BUN_INSTALL_GLOBAL_DIR:-$bun_root/install/global}"
    path_exists "$bun_global/node_modules/$PACKAGE" || return 1
    bun_cmd="$(bun_executable)"
    if [ -z "$bun_cmd" ]; then
        echo "Found $PACKAGE in bun's global packages (${bun_global}), but bun is not available to remove it"
        exit 1
    fi
    echo "Removing the bun global package $PACKAGE..."
    "$bun_cmd" remove -g "$PACKAGE" || {
        echo "Failed to remove $PACKAGE with bun"
        exit 1
    }
    remove_taken_over_launcher "${BUN_INSTALL_BIN:-$bun_root/bin}/omp"
}

# Remove an npm global install of the package. Returns 1 when there is none.
uninstall_npm_package() {
    command -v npm >/dev/null 2>&1 || return 1
    npm_root="$(npm root -g 2>/dev/null)" || return 1
    [ -n "$npm_root" ] && path_exists "$npm_root/$PACKAGE" || return 1
    echo "Removing the npm global package $PACKAGE..."
    npm uninstall -g "$PACKAGE" || {
        echo "Failed to remove $PACKAGE with npm"
        exit 1
    }
    remove_taken_over_launcher "$(npm prefix -g)/bin/omp"
}

# Refuse to delete a state root that is the home directory, / or an ancestor of
# the home directory, as a PI_CONFIG_DIR of "." or ".." would name.
assert_safe_state_root() {
    root_real="$(cd "$1" && pwd -P)"
    home_real="$(cd "$HOME" && pwd -P)"
    case "$root_real" in
        /) unsafe=1 ;;
        *)
            case "$home_real/" in
                "$root_real"/*) unsafe=1 ;;
                *) unsafe="" ;;
            esac
            ;;
    esac
    if [ -n "$unsafe" ]; then
        echo "Refusing to delete omp's state at $1: it contains the home directory (check PI_CONFIG_DIR)"
        exit 1
    fi
}

# Check every state destination before uninstalling anything for --purge.
assert_safe_state_roots() {
    state_root="$HOME/${PI_CONFIG_DIR:-.omp}"
    if [ -d "$state_root" ]; then assert_safe_state_root "$state_root"; fi
    for xdg_home in "${XDG_DATA_HOME:-}" "${XDG_STATE_HOME:-}" "${XDG_CACHE_HOME:-}"; do
        if [ -n "$xdg_home" ] && [ -d "$xdg_home/omp" ]; then
            assert_safe_state_root "$xdg_home/omp"
        fi
    done
}

# Only --purge deletes state. The directories are the config
# root ($HOME/$PI_CONFIG_DIR, default ~/.omp) and any $XDG_*_HOME/omp that
# `omp config init-xdg` moved state to.
remove_state() {
    set --
    state_root="$HOME/${PI_CONFIG_DIR:-.omp}"
    if [ -d "$state_root" ]; then
        set -- "$state_root"
    fi
    for xdg_home in "${XDG_DATA_HOME:-}" "${XDG_STATE_HOME:-}" "${XDG_CACHE_HOME:-}"; do
        [ -n "$xdg_home" ] && [ -d "$xdg_home/omp" ] || continue
        for listed in "$@"; do
            [ "$listed" = "$xdg_home/omp" ] && continue 2
        done
        set -- "$@" "$xdg_home/omp"
    done
    [ $# -gt 0 ] || return 0

    if [ -z "$PURGE" ]; then
        echo ""
        echo "Kept omp's state (sessions, settings, credentials, caches, worktrees):"
        printf '  %s\n' "$@"
        echo "To delete it as well, re-run with --purge."
        return 0
    fi

    assert_safe_state_roots
    for state_dir in "$@"; do
        remove_path "$state_dir"
    done
    echo "✓ Deleted omp's state"
}

# Remove what this script installs (the binary in INSTALL_DIR or the bun global
# package), an npm global install, and explicitly purged state. Homebrew
# installs are left to brew.
uninstall_omp() {
    removed=""
    brewed=""
    if path_exists "${INSTALL_DIR}/omp"; then
        if [ -f "${INSTALL_DIR}/omp" ] && ! [ -L "${INSTALL_DIR}/omp" ]; then
            remove_path "${INSTALL_DIR}/omp"
            remove_update_leftovers "${INSTALL_DIR}/omp"
            removed=1
        else
            echo "Kept ${INSTALL_DIR}/omp: it is not an installer-owned regular binary; remove it with the tool that installed it."
        fi
    else
        remove_update_leftovers "${INSTALL_DIR}/omp"
    fi
    if uninstall_bun_package; then
        removed=1
    fi
    if uninstall_npm_package; then
        removed=1
    fi
    if command -v brew >/dev/null 2>&1 && brew list --formula omp >/dev/null 2>&1; then
        brewed=1
        echo "omp is installed with Homebrew; remove it with: brew uninstall omp"
    fi

    if [ -n "$removed" ]; then
        echo ""
        echo "✓ Uninstalled omp"
    elif [ -z "$brewed" ]; then
        echo "No omp install found in ${INSTALL_DIR} or in bun's or npm's global packages."
    fi

    hash -r 2>/dev/null || true
    REMAINING_OMP="$(command -v omp 2>/dev/null || true)"
    if [ -n "$REMAINING_OMP" ] && [ -z "$brewed" ]; then
        echo "'omp' still resolves to ${REMAINING_OMP}, which this script did not install; remove it with the tool that installed it."
    fi

    remove_state
}

# Main logic
if [ -n "$UNINSTALL" ]; then
    if [ -n "$PURGE" ]; then assert_safe_state_roots; fi
    uninstall_omp
    exit 0
fi

case "$MODE" in
    source)
        if ! has_bun; then install_bun; fi
        require_bun_version
        if ! bun_arch_matches_host; then
            echo "Error: bun reports architecture '$(bun_arch)' but this host is '$(host_arch)'."
            echo "Installing from source with this bun would produce a mismatched binary"
            echo "(e.g. x86_64 under Rosetta on Apple Silicon), causing slow startup and AVX warnings."
            echo "Install a native bun for your architecture, or re-run without --source to fetch the prebuilt $(host_arch) binary."
            exit 1
        fi
        install_from_source
        ;;
    *)
        # Never let an existing Bun route the default through upstream npm.
        install_binary
        ;;
esac
