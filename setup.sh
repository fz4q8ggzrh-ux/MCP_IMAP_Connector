#!/usr/bin/env bash
# Interactive setup for mail-mcp on macOS.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/fz4q8ggzrh-ux/MCP_IMAP_Connector/main/setup.sh)
#
# or, from a clone:  ./setup.sh
#
# It asks for each account step by step, tests the login before saving anything,
# stores app passwords in the macOS Keychain and connects the server to Claude.
set -euo pipefail

REPO_URL="https://github.com/fz4q8ggzrh-ux/MCP_IMAP_Connector.git"
KEYCHAIN_SERVICE="mail-mcp"
CONFIG_DIR="$HOME/.config/mail-mcp"
CONFIG_FILE="$CONFIG_DIR/config.json"
DESKTOP_CONFIG="$HOME/Library/Application Support/Claude/claude_desktop_config.json"

# ---------- language: Italian if the system is Italian, English otherwise ----------
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  it*) IT=1 ;;
  *) IT=0 ;;
esac
[ "${MAIL_SETUP_LANG:-}" = "it" ] && IT=1
[ "${MAIL_SETUP_LANG:-}" = "en" ] && IT=0
t() { if [ "$IT" = 1 ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }

# ---------- terminal helpers (read from the terminal even when piped) ----------
if [ -t 1 ]; then B=$'\e[1m'; G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; N=$'\e[0m'; else B='' G='' R='' Y='' N=''; fi
TTY=/dev/tty
{ : <"$TTY"; } 2>/dev/null || TTY=/dev/stdin
say()   { printf '%s\n' "$*"; }
step()  { printf '\n%s== %s ==%s\n' "$B" "$*" "$N"; }
ok()    { printf '%s✓%s %s\n' "$G" "$N" "$*"; }
warn()  { printf '%s!%s %s\n' "$Y" "$N" "$*"; }
fail()  { printf '%s✗%s %s\n' "$R" "$N" "$*"; }
die()   { fail "$*"; exit 1; }

ask() { # ask "question" default -> REPLY
  local q="$1" def="${2:-}"
  if [ -n "$def" ]; then printf '%s [%s]: ' "$q" "$def"; else printf '%s: ' "$q"; fi
  IFS= read -r REPLY <"$TTY" || REPLY=""
  [ -n "$REPLY" ] || REPLY="$def"
}

ask_secret() { # ask_secret "question" -> REPLY (not echoed)
  printf '%s: ' "$1"
  IFS= read -rs REPLY <"$TTY" || REPLY=""
  printf '\n'
}

yes_no() { # yes_no "question" Y|N -> exit status
  local def="$1" hint
  shift
  if [ "$def" = Y ]; then hint=$(t "Y/n" "S/n"); else hint=$(t "y/N" "s/N"); fi
  printf '%s [%s]: ' "$*" "$hint"
  IFS= read -r REPLY <"$TTY" || REPLY=""
  REPLY="${REPLY:-$def}"
  case "$REPLY" in [YySs]*) return 0 ;; *) return 1 ;; esac
}

open_url() { command -v open >/dev/null && open "$1" >/dev/null 2>&1 || true; }

# ---------- keychain ----------
keychain_has() { security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$1" >/dev/null 2>&1; }
keychain_save() { # account password
  case "$2" in
    *'"'*|*'\'*) security add-generic-password -U -s "$KEYCHAIN_SERVICE" -a "$1" -w "$2" ;;
    # Normal case: fed on stdin, so the password never appears in the process list.
    *) printf 'add-generic-password -U -s "%s" -a "%s" -w "%s"\n' "$KEYCHAIN_SERVICE" "$1" "$2" | security -i >/dev/null ;;
  esac
}

# ---------- 1. requirements ----------
step "$(t "1/6 Requirements" "1/6 Requisiti")"
[ "$(uname)" = Darwin ] || [ -n "${MAIL_SETUP_ALLOW_NON_MAC:-}" ] || die "$(t "This script is for macOS." "Questo script è per macOS.")"
command -v security >/dev/null || die "$(t "The macOS 'security' tool is missing." "Manca lo strumento 'security' di macOS.")"
command -v git >/dev/null || die "$(t "git is missing: run  xcode-select --install  and try again." "Manca git: esegui  xcode-select --install  e riprova.")"

node_ok() { command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]; }
if ! node_ok; then
  if command -v brew >/dev/null && yes_no Y "$(t "Node.js 20+ is needed. Install it with Homebrew now?" "Serve Node.js 20 o successivo. Lo installo ora con Homebrew?")"; then
    brew install node
  fi
  node_ok || die "$(t "Install Node.js 20+ from https://nodejs.org and run this script again." "Installa Node.js 20+ da https://nodejs.org e rilancia lo script.")"
fi
NODE_BIN="$(command -v node)"
ok "Node.js $(node --version) ($NODE_BIN)"

# ---------- 2. download and build ----------
step "$(t "2/6 Download and build" "2/6 Download e compilazione")"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd || true)"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/package.json" ] && grep -q '"name": "mail-mcp"' "$SCRIPT_DIR/package.json"; then
  APP_DIR="$SCRIPT_DIR"
else
  say "$(t "Press Enter to install in the suggested folder, or type another full path." "Premi Invio per installare nella cartella proposta, oppure scrivi un altro percorso completo.")"
  while :; do
    ask "$(t "Install folder" "Cartella di installazione")" "$HOME/mail-mcp"
    case "$(printf '%s' "$REPLY" | tr '[:upper:]' '[:lower:]')" in
      y|yes|s|si|sì|ok|n|no) warn "$(t "That is an answer, not a folder. Press Enter to accept the suggestion." "Questa è una risposta, non una cartella. Premi Invio per accettare quella proposta.")"; continue ;;
    esac
    APP_DIR="${REPLY/#\~/$HOME}"
    # Always store an absolute path: Claude Desktop does not start servers from this folder.
    case "$APP_DIR" in /*) ;; *) APP_DIR="$PWD/$APP_DIR" ;; esac
    break
  done
  if [ -d "$APP_DIR/.git" ]; then
    # Older versions of this script ran "npm install", which can rewrite the lock file and block the update.
    git -C "$APP_DIR" checkout --quiet -- package-lock.json 2>/dev/null || true
    git -C "$APP_DIR" pull --ff-only --quiet || warn "$(t "Could not update the existing copy; using it as is." "Non riesco ad aggiornare la copia esistente; uso quella.")"
  elif [ -e "$APP_DIR" ] && [ -n "$(ls -A "$APP_DIR" 2>/dev/null)" ]; then
    die "$(t "$APP_DIR exists and is not empty." "$APP_DIR esiste e non è vuota.")"
  else
    git clone --quiet "$REPO_URL" "$APP_DIR"
  fi
fi
(cd "$APP_DIR" && npm ci --no-fund --no-audit --no-update-notifier --loglevel=error && npm run build --silent --no-update-notifier)
SERVER="$APP_DIR/dist/index.js"
[ -f "$SERVER" ] || die "$(t "Build failed." "Compilazione non riuscita.")"
ok "$(t "Built in" "Compilato in") $APP_DIR"

# ---------- 3. accounts ----------
step "$(t "3/6 Mail accounts" "3/6 Account email")"
DEFAULT_NAME="$(id -F 2>/dev/null || true)"
ask "$(t "Your name, as recipients will see it" "Il tuo nome, come lo vedranno i destinatari")" "$DEFAULT_NAME"
FULL_NAME="$REPLY"

ACCOUNTS_JSON="[]"   # grows as accounts are confirmed
CONFIGURED=""

# account_json provider address imapUser -> one account object (built by node so quoting is always right)
account_json() {
  FULL_NAME="$FULL_NAME" P="$1" U="$2" IU="${3:-}" node -e '
    const e = process.env, a = { name: e.P, provider: e.P, user: e.U };
    if (e.FULL_NAME) a.from = `${e.FULL_NAME.replace(/[<>"]/g, "")} <${e.U}>`;
    if (e.IU) a.imapUser = e.IU;
    process.stdout.write(JSON.stringify(a));'
}

# check_login provider address password imapUser -> prints the result line, returns 0 if OK
check_login() {
  local acc env_name
  acc="$(account_json "$1" "$2" "${4:-}")"
  env_name="MAIL_PASSWORD_$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')"
  env -u MAIL_USER -u MAIL_CONFIG MAIL_ACCOUNTS="[$acc]" "$env_name=$3" "$NODE_BIN" "$SERVER" --check
}

add_account() { # provider address imapUser
  local acc
  acc="$(account_json "$1" "$2" "${3:-}")"
  ACCOUNTS_JSON="$(A="$ACCOUNTS_JSON" N="$acc" node -e 'const a = JSON.parse(process.env.A); a.push(JSON.parse(process.env.N)); process.stdout.write(JSON.stringify(a));')"
  CONFIGURED="${CONFIGURED:+$CONFIGURED, }$1 ($2)"
}

setup_account() { # provider label domain-hint app-password-url help-text
  local provider="$1" label="$2" hint="$3" url="$4" help="$5" address password imap_user="" result
  say ""
  yes_no Y "$(t "Set up $label?" "Configuro $label?")" || return 0

  while :; do
    ask "$(t "$label address" "Indirizzo $label") ($hint)"
    address="$(printf '%s' "$REPLY" | tr -d '[:space:]')"
    [[ "$address" == *@*.* ]] && break
    warn "$(t "That does not look like an email address." "Non sembra un indirizzo email.")"
  done

  if keychain_has "$address" && yes_no Y "$(t "A password for $address is already in the Keychain. Use it?" "Nel Portachiavi c'è già una password per $address. La uso?")"; then
    password="$(security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$address" -w)"
  else
    say ""
    say "$help"
    if yes_no Y "$(t "Open that page in the browser now?" "Apro ora quella pagina nel browser?")"; then open_url "$url"; fi
    password=""
  fi

  while :; do
    if [ -z "$password" ]; then
      ask_secret "$(t "Paste the $label app password (it will not be shown)" "Incolla la password per le app di $label (non verrà mostrata)")"
      password="$REPLY"
      [ "$provider" = gmail ] && password="$(printf '%s' "$password" | tr -d '[:space:]')"
      [ -n "$password" ] || continue
    fi
    say "$(t "Testing the login..." "Provo l'accesso...")"
    if result="$(check_login "$provider" "$address" "$password" "$imap_user" 2>&1)"; then
      ok "$(t "Login works for" "Accesso riuscito per") $address"
      keychain_save "$address" "$password"
      ok "$(t "Password saved in the Keychain (service" "Password salvata nel Portachiavi (servizio") \"$KEYCHAIN_SERVICE\")"
      add_account "$provider" "$address" "$imap_user"
      return 0
    fi
    fail "${result#FAIL  }"
    # iCloud sometimes wants only the part before the @ as IMAP username.
    if [ "$provider" = icloud ] && [ -z "$imap_user" ] && [[ "$result" == *"IMAP: auth"* ]] && [[ "$result" != *"SMTP: auth"* ]]; then
      imap_user="${address%@*}"
      say "$(t "Trying IMAP username \"$imap_user\" instead..." "Provo come utente IMAP \"$imap_user\"...")"
      continue
    fi
    if [[ "$result" == *"cannot reach"* ]]; then
      warn "$(t "Check your internet connection, VPN or firewall." "Controlla la connessione internet, la VPN o il firewall.")"
    else
      warn "$(t "Make sure you pasted an APP password, not your normal password." "Assicurati di aver incollato una password PER LE APP, non quella normale.")"
    fi
    yes_no Y "$(t "Try again?" "Riprovo?")" || { warn "$(t "$label skipped." "$label saltato.")"; return 0; }
    password=""
    imap_user=""
  done
}

setup_account icloud "iCloud" "name@icloud.com" "https://account.apple.com" "$(t \
"iCloud needs an app-specific password:
  account.apple.com → Sign-In and Security → App-Specific Passwords → create one named \"mail-mcp\"." \
"iCloud richiede una password specifica per le app:
  account.apple.com → Accesso e sicurezza → Password specifiche per le app → creane una chiamata \"mail-mcp\".")"

setup_account gmail "Gmail" "name@gmail.com" "https://myaccount.google.com/apppasswords" "$(t \
"Gmail needs an app password, which requires 2-Step Verification:
  1. turn on 2-Step Verification: https://myaccount.google.com/signinoptions/twosv
  2. create an app password named \"mail-mcp\": https://myaccount.google.com/apppasswords
  If that page says the setting is not available: 2-Step Verification is off, uses only
  security keys/passkeys, or your Workspace admin disabled app passwords." \
"Gmail richiede una password per le app, che a sua volta richiede la verifica in due passaggi:
  1. attiva la verifica in due passaggi: https://myaccount.google.com/signinoptions/twosv
  2. crea una password per le app chiamata \"mail-mcp\": https://myaccount.google.com/apppasswords
  Se la pagina dice che l'impostazione non è disponibile: la verifica in due passaggi è spenta,
  usa solo chiavi di sicurezza/passkey, oppure l'amministratore Workspace le ha disattivate.")"

[ -n "$CONFIGURED" ] || die "$(t "No account was set up; nothing to do." "Nessun account configurato; non c'è altro da fare.")"

# ---------- 4. safety options ----------
step "$(t "4/6 Safety options" "4/6 Opzioni di sicurezza")"
READ_ONLY=false
yes_no Y "$(t "Allow Claude to send, move and mark email? (No = read-only)" "Permetti a Claude di inviare, spostare e segnare le email? (No = sola lettura)")" || READ_ONLY=true
ALLOWED=""
if [ "$READ_ONLY" = false ]; then
  say "$(t "You can limit who Claude may write to, e.g.  @mycompany.com, mum@example.com" "Puoi limitare a chi Claude può scrivere, es.  @azienda.it, mamma@esempio.it")"
  ask "$(t "Allowed recipients (empty = anyone)" "Destinatari ammessi (vuoto = chiunque)")" ""
  ALLOWED="$REPLY"
fi

# ---------- 5. write the configuration ----------
step "$(t "5/6 Configuration" "5/6 Configurazione")"
mkdir -p "$CONFIG_DIR"
if [ -f "$CONFIG_FILE" ]; then
  cp "$CONFIG_FILE" "$CONFIG_FILE.bak"
  warn "$(t "Previous configuration saved as" "Configurazione precedente salvata come") $CONFIG_FILE.bak"
fi
A="$ACCOUNTS_JSON" RO="$READ_ONLY" AL="$ALLOWED" F="$CONFIG_FILE" node -e '
  const e = process.env, cfg = { accounts: JSON.parse(e.A) };
  if (e.RO === "true") cfg.readOnly = true;
  const allowed = e.AL.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length) cfg.allowedRecipients = allowed;
  require("fs").writeFileSync(e.F, JSON.stringify(cfg, null, 2) + "\n");'
ok "$CONFIG_FILE"

# Final check through the real path: config file + Keychain.
if env -u MAIL_USER -u MAIL_ACCOUNTS -u MAIL_CONFIG "$NODE_BIN" "$SERVER" --check; then
  ok "$(t "Every account works with the saved configuration." "Tutti gli account funzionano con la configurazione salvata.")"
else
  warn "$(t "The final check failed; see the lines above." "La verifica finale non è riuscita; vedi le righe sopra.")"
fi

# ---------- 6. connect to Claude ----------
step "$(t "6/6 Connect to Claude" "6/6 Collegamento a Claude")"
if [ -d "$HOME/Library/Application Support/Claude" ] || [ -d "/Applications/Claude.app" ]; then
  if yes_no Y "$(t "Add the \"mail\" connector to Claude Desktop?" "Aggiungo il connettore \"mail\" a Claude Desktop?")"; then
    mkdir -p "$(dirname "$DESKTOP_CONFIG")"
    [ -f "$DESKTOP_CONFIG" ] && cp "$DESKTOP_CONFIG" "$DESKTOP_CONFIG.bak"
    F="$DESKTOP_CONFIG" NB="$NODE_BIN" S="$SERVER" node -e '
      const fs = require("fs"), e = process.env;
      let c = {};
      if (fs.existsSync(e.F) && fs.readFileSync(e.F, "utf8").trim()) c = JSON.parse(fs.readFileSync(e.F, "utf8"));
      c.mcpServers = c.mcpServers || {};
      c.mcpServers.mail = { command: e.NB, args: [e.S] };
      fs.writeFileSync(e.F, JSON.stringify(c, null, 2) + "\n");' \
      && ok "$(t "Claude Desktop configured. Quit it (⌘Q) and open it again." "Claude Desktop configurato. Chiudilo (⌘Q) e riaprilo.")" \
      || fail "$(t "Could not edit" "Non riesco a modificare") $DESKTOP_CONFIG"
  fi
fi
if command -v claude >/dev/null; then
  if yes_no Y "$(t "Add the \"mail\" connector to Claude Code?" "Aggiungo il connettore \"mail\" a Claude Code?")"; then
    claude mcp remove mail --scope user >/dev/null 2>&1 || true
    claude mcp add mail --scope user -- "$NODE_BIN" "$SERVER" >/dev/null && ok "Claude Code"
  fi
fi

say ""
ok "$(t "Done. Accounts:" "Fatto. Account:") $CONFIGURED"
say "$(t "Try asking Claude: \"What unread email do I have?\"" "Prova a chiedere a Claude: \"Quali email non lette ho?\"")"
say "$(t "Run this script again any time to change accounts or passwords." "Puoi rilanciare questo script quando vuoi per cambiare account o password.")"
