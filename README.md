# mail-mcp

Server MCP locale che collega Claude (Desktop o Code) alla tua casella email:
legge con **IMAP** e invia con **SMTP**. I valori predefiniti sono per **iCloud Mail**,
ma funziona con qualsiasi provider IMAP/SMTP.

Gira sul tuo Mac: le credenziali restano nel Portachiavi e nessuna porta viene esposta.

## Strumenti

| Strumento | Cosa fa |
|---|---|
| `list_folders` | Elenca le cartelle con messaggi totali e non letti |
| `search_messages` | Cerca per mittente, destinatario, oggetto, testo, date, non letti, contrassegnati (dal più recente) |
| `read_message` | Legge un messaggio: intestazioni, testo, elenco allegati. **Non** lo segna come letto (a meno di `markAsRead`) |
| `save_attachment` | Salva un allegato in `~/Downloads/mail-mcp` (i piccoli allegati di testo sono restituiti anche inline) |
| `set_flags` | Segna come letto/non letto, contrassegnato/non contrassegnato |
| `move_messages` | Sposta messaggi in un'altra cartella (Archivio, Cestino, ...) |
| `send_email` | Invia via SMTP (STARTTLS obbligatorio), con allegati, risposte nel thread (`In-Reply-To`/`References`), e salva una copia in "Sent Messages" |
| `save_draft` | Salva una bozza in "Drafts" senza inviarla, da rivedere in Mail |

## Installazione

Serve Node.js 20 o successivo (`brew install node`).

```sh
git clone <url-del-repository> ~/mail-mcp
cd ~/mail-mcp
npm install
npm run build
```

### 1. Password specifica per l'app (iCloud)

iCloud non accetta la password dell'Apple Account per IMAP/SMTP.

1. Vai su <https://account.apple.com> → **Accesso e sicurezza** → **Password specifiche per le app**.
2. Creane una (es. "mail-mcp") e copiala.

### 2. Salvala nel Portachiavi

```sh
security add-generic-password -s mail-mcp -a nome@icloud.com -w
```

Il comando chiede la password: incolla quella dell'app. Il server la legge da solo
dal Portachiavi (servizio `mail-mcp`, account = `MAIL_USER`).
In alternativa puoi passare `MAIL_PASSWORD` come variabile d'ambiente.

### 3. Collegalo a Claude

**Claude Desktop** — modifica `~/Library/Application Support/Claude/claude_desktop_config.json`
(Impostazioni → Sviluppatore → Modifica configurazione):

```json
{
  "mcpServers": {
    "mail": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/TUO_UTENTE/mail-mcp/dist/index.js"],
      "env": {
        "MAIL_USER": "nome@icloud.com"
      }
    }
  }
}
```

Usa il percorso completo di `node` (`which node`): Claude Desktop non legge il PATH della shell.
Poi riavvia Claude Desktop.

**Claude Code**:

```sh
claude mcp add mail --scope user -e MAIL_USER=nome@icloud.com -- node ~/mail-mcp/dist/index.js
```

## Configurazione

| Variabile | Predefinito | Note |
|---|---|---|
| `MAIL_USER` | — (obbligatoria) | Indirizzo iCloud completo; usato per SMTP e Portachiavi |
| `MAIL_PASSWORD` | dal Portachiavi | Password specifica per l'app |
| `MAIL_KEYCHAIN_SERVICE` | `mail-mcp` | Nome del servizio nel Portachiavi |
| `MAIL_IMAP_USER` | `MAIL_USER` | Se iCloud rifiuta l'indirizzo completo, prova solo la parte prima della `@` |
| `MAIL_FROM` | `MAIL_USER` | Mittente, es. `"Nome Cognome <alias@icloud.com>"` o un dominio personalizzato |
| `MAIL_IMAP_HOST` / `MAIL_IMAP_PORT` | `imap.mail.me.com` / `993` | TLS sempre, tranne sulla porta 143 |
| `MAIL_SMTP_HOST` / `MAIL_SMTP_PORT` | `smtp.mail.me.com` / `587` | 587 = STARTTLS obbligatorio, 465 = TLS diretto |
| `MAIL_SENT_FOLDER` / `MAIL_DRAFTS_FOLDER` | rilevate automaticamente | Su iCloud: `Sent Messages` e `Drafts` |
| `MAIL_READ_ONLY` | `0` | `1` = espone solo gli strumenti di lettura |
| `MAIL_ALLOWED_RECIPIENTS` | vuoto (tutti) | Lista separata da virgole di indirizzi o domini (`boss@work.com,@famiglia.it`) |
| `MAIL_DOWNLOAD_DIR` | `~/Downloads/mail-mcp` | Dove salvare gli allegati |

## Sicurezza

- Claude chiede conferma prima di ogni chiamata a uno strumento (salvo che tu l'abbia
  autorizzato in modo permanente): per `send_email` lascia la conferma attiva.
- `send_email` è marcato come distruttivo e la sua descrizione chiede a Claude di mostrarti
  destinatari, oggetto e testo prima dell'invio. Per la massima prudenza usa `save_draft`
  e invia tu da Mail.
- Il contenuto delle email è testo esterno: una mail può contenere istruzioni rivolte
  all'assistente. Valuta `MAIL_READ_ONLY=1` o `MAIL_ALLOWED_RECIPIENTS` se colleghi
  caselle che ricevono molta posta sconosciuta.
- Ogni operazione apre una connessione IMAP e la chiude: nessuna sessione resta aperta.

## Test

```sh
npm test   # test unitari
```

Il test end-to-end usa un vero server IMAP (es. Dovecot locale con le cartelle
`Sent Messages`, `Drafts`, `Archive`) e un server SMTP di prova con STARTTLS:

```sh
MAIL_E2E_IMAP_PORT=1993 MAIL_E2E_USER=tester@icloud.com MAIL_E2E_PASSWORD=secret npm test
```
