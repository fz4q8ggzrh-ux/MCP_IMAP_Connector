# mail-mcp

[English](README.md) · **Italiano**

Server MCP locale che collega Claude (Desktop o Code) alle tue caselle email:
legge con **IMAP** e invia con **SMTP**. Gestisce **più account insieme**, con
impostazioni pronte per **iCloud** e **Gmail**; qualsiasi altro provider IMAP/SMTP
si configura a mano.

Gira sul tuo Mac: le password restano nel Portachiavi e nessuna porta viene esposta.

## Strumenti

Ogni strumento ha un parametro `account` (`"icloud"`, `"gmail"`, ...). Le ricerche e
l'elenco cartelle, se non indichi l'account, coprono **tutti** gli account; le azioni su
un messaggio e l'invio richiedono sempre l'account (con più account configurati).

| Strumento | Cosa fa |
|---|---|
| `list_accounts` | Elenca gli account configurati |
| `list_folders` | Cartelle con messaggi totali e non letti |
| `search_messages` | Cerca per mittente, destinatario, oggetto, testo, date, non letti, contrassegnati (dal più recente). Su Gmail accetta anche `gmailQuery` con la sintassi di ricerca di Gmail (`has:attachment`, `label:fatture`, `newer_than:7d`, `category:primary`, ...) |
| `read_message` | Intestazioni, testo, elenco allegati. **Non** segna come letto (a meno di `markAsRead`) |
| `save_attachment` | Salva un allegato in `~/Downloads/mail-mcp` (i piccoli allegati di testo sono restituiti anche inline) |
| `set_flags` | Letto/non letto, contrassegnato/non contrassegnato |
| `move_messages` | Sposta in un'altra cartella dello stesso account |
| `send_email` | Invia via SMTP (STARTTLS obbligatorio), con allegati e risposte nel thread (`In-Reply-To`/`References`) |
| `save_draft` | Salva una bozza senza inviarla, da rivedere in Mail o in Gmail |

### Nomi di cartella comuni

iCloud e Gmail chiamano le cartelle in modo diverso (`Sent Messages` contro
`[Gmail]/Posta inviata`). Ovunque si indichi una cartella si possono usare questi alias,
risolti tramite le cartelle speciali IMAP (SPECIAL-USE):

| Alias | iCloud | Gmail |
|---|---|---|
| `sent` | Sent Messages | [Gmail]/Sent Mail (o il nome localizzato) |
| `drafts` | Drafts | [Gmail]/Drafts |
| `trash` | Deleted Messages | [Gmail]/Trash |
| `junk` / `spam` | Junk | [Gmail]/Spam |
| `archive` | Archive | [Gmail]/All Mail (= archiviare in Gmail) |

### Differenze gestite tra provider

- **Copia in Inviati:** iCloud non la salva da solo, quindi il server la aggiunge via IMAP.
  Gmail invece la salva automaticamente: il server non la aggiunge, così non ci sono doppioni.
- **Archiviare** su Gmail significa spostare il messaggio in "Tutti i messaggi"
  (toglie l'etichetta Posta in arrivo): l'alias `archive` fa esattamente questo.
- **Etichette Gmail:** via IMAP le etichette appaiono come cartelle; per cercarle usa
  `gmailQuery: "label:nome"`.

## Configurazione rapida (consigliata)

Esegui questo comando nel Terminale del Mac:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/fz4q8ggzrh-ux/MCP_IMAP_Connector/main/setup.sh)
```

Lo script ti guida passo per passo:

1. controlla che ci sia Node.js 20 o successivo e, se manca, propone di installarlo con Homebrew;
2. scarica e compila il server in `~/mail-mcp`;
3. chiede gli indirizzi iCloud e Gmail, apre la pagina dove creare la password per le app
   e **prova l'accesso prima di salvare qualsiasi cosa**. Se la password è sbagliata ti
   dice perché e ti fa riprovare. Per iCloud prova da solo anche il nome utente IMAP corto;
4. salva le password nel Portachiavi di macOS;
5. chiede se Claude può inviare email o solo leggerle, ed eventualmente a quali
   destinatari può scrivere;
6. scrive `~/.config/mail-mcp/config.json` e aggiunge il connettore a Claude Desktop e a
   Claude Code.

Puoi rilanciarlo quando vuoi per cambiare account o password: riusa quelle già salvate
nel Portachiavi. Per verificare in qualsiasi momento la configurazione salvata:

```sh
node ~/mail-mcp/dist/index.js --check
```

## Configurazione manuale

Serve Node.js 20 o successivo (`brew install node`).

```sh
git clone https://github.com/fz4q8ggzrh-ux/MCP_IMAP_Connector.git ~/mail-mcp
cd ~/mail-mcp
npm install
npm run build
```

### 1. Password per le app

Né iCloud né Gmail accettano la password normale per IMAP/SMTP.

- **iCloud:** <https://account.apple.com> → **Accesso e sicurezza** → **Password specifiche per le app** → crea "mail-mcp".
- **Gmail:** serve la **verifica in due passaggi** attiva. Poi
  <https://myaccount.google.com/apppasswords> → crea "mail-mcp" → copia le 16 lettere
  (senza spazi). Gli account Google Workspace possono avere le password per le app
  disattivate dall'amministratore.

### 2. Salvale nel Portachiavi

Una voce per account, con servizio `mail-mcp` e come account l'indirizzo email:

```sh
security add-generic-password -s mail-mcp -a nome@icloud.com -w
security add-generic-password -s mail-mcp -a nome@gmail.com -w
```

Ogni comando chiede la password: incolla quella per le app.

### 3. File di configurazione

Crea `~/.config/mail-mcp/config.json`:

```json
{
  "accounts": [
    { "name": "icloud", "user": "nome@icloud.com", "from": "Nome Cognome <nome@icloud.com>" },
    { "name": "gmail",  "user": "nome@gmail.com",  "from": "Nome Cognome <nome@gmail.com>" }
  ]
}
```

Il provider viene riconosciuto dal dominio (`icloud.com`, `me.com`, `mac.com`, `gmail.com`).
Per un alias o un dominio personalizzato indica `"provider": "icloud"` o `"provider": "gmail"`.

### 4. Collegalo a Claude

**Claude Desktop**: modifica `~/Library/Application Support/Claude/claude_desktop_config.json`
(Impostazioni → Sviluppatore → Modifica configurazione):

```json
{
  "mcpServers": {
    "mail": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/TUO_UTENTE/mail-mcp/dist/index.js"]
    }
  }
}
```

Usa il percorso completo di `node` (`which node`): Claude Desktop non legge il PATH della
shell. Poi riavvia Claude Desktop.

**Claude Code**:

```sh
claude mcp add mail --scope user -- node ~/mail-mcp/dist/index.js
```

Prova chiedendo: *"Quali email non lette ho su iCloud e su Gmail?"*

## Configurazione completa

Campi di ogni account in `config.json`:

| Campo | Predefinito | Note |
|---|---|---|
| `user` | — (obbligatorio) | Indirizzo completo; usato per SMTP e Portachiavi |
| `name` | il provider (`icloud`, `gmail`) | Nome dell'account negli strumenti; obbligatorio se hai due account dello stesso provider |
| `provider` | dal dominio | `icloud`, `gmail` o `custom` |
| `from` | `user` | Mittente visualizzato, es. `"Nome <alias@icloud.com>"`. Su Gmail un indirizzo diverso funziona solo se è configurato in Gmail come "Invia messaggio come", altrimenti Gmail lo sostituisce con il tuo |
| `imapUser` | `user` | iCloud: se rifiuta l'indirizzo completo, prova solo la parte prima della `@` |
| `imap` / `smtp` | preset del provider | `{ "host": "...", "port": 993, "secure": true }`; obbligatori con `custom` |
| `saveSentCopy` | `true` (iCloud, custom), `false` (Gmail) | Aggiunge una copia in Inviati dopo l'invio |
| `sentFolder` / `draftsFolder` | rilevate | Solo se il rilevamento automatico non funziona |
| `readOnly` | `false` | Solo lettura per questo account |
| `allowedRecipients` | tutti | Indirizzi o domini ammessi, es. `["boss@work.com", "@famiglia.it"]` |
| `keychainService` | `mail-mcp` | Servizio del Portachiavi da cui leggere la password |

Al livello principale del file: `downloadDir`, `readOnly` e `allowedRecipients`
(valgono per tutti gli account).

Variabili d'ambiente (utili per test o per chi non vuole il file):

| Variabile | Uso |
|---|---|
| `MAIL_CONFIG` | Percorso alternativo del file di configurazione |
| `MAIL_ACCOUNTS` | La lista degli account come JSON, al posto del file |
| `MAIL_PASSWORD_<NOME>` | Password dell'account `<nome>` (es. `MAIL_PASSWORD_GMAIL`), al posto del Portachiavi |
| `MAIL_USER`, `MAIL_PASSWORD`, `MAIL_PROVIDER`, ... | Configurazione di un solo account, compatibile con la v0.1 |
| `MAIL_READ_ONLY=1` | Tutti gli account in sola lettura |
| `MAIL_ALLOWED_RECIPIENTS` | Allow-list globale, separata da virgole |
| `MAIL_DOWNLOAD_DIR` | Cartella per gli allegati |

## Sicurezza

- Claude chiede conferma prima di ogni chiamata a uno strumento (salvo che tu l'abbia
  autorizzato in modo permanente): per `send_email` lascia la conferma attiva.
- `send_email` è marcato come distruttivo e la sua descrizione chiede a Claude di mostrarti
  account mittente, destinatari, oggetto e testo prima dell'invio. Per la massima prudenza
  usa `save_draft` e invia tu.
- L'invio richiede sempre di indicare l'account: Claude non può scegliere da solo da quale
  indirizzo scrivere.
- Il contenuto delle email è testo esterno: una mail può contenere istruzioni rivolte
  all'assistente. Valuta `readOnly` o `allowedRecipients` per le caselle che ricevono molta
  posta sconosciuta.
- Ogni operazione apre una connessione IMAP e la chiude: nessuna sessione resta aperta.

## Test

```sh
npm test   # test unitari
```

Il test end-to-end usa due server IMAP Dovecot locali (porta 1993 con le cartelle di
iCloud, porta 1994 con quelle di Gmail, entrambi con TLS) e due server SMTP di prova con
STARTTLS avviati dal test stesso:

```sh
MAIL_E2E=1 npm test
```

Credenziali e cartelle attese sono descritte in cima a `test/e2e.test.mjs`.
