# Arzeno self-hosted (server / NAS, folosit din browser) — plan de proiectare

> **Stare:** aprobat pe 2026-12-01, cu recomandările din §13 (D1–D14). Implementarea începe cu faza 0.
> **Țintă:** a treia gazdă (host) a aceluiași cod: pe lângă extensia VS Code și aplicația desktop Electron, un server
> Node care rulează în Docker pe un server Linux sau pe un NAS și servește aceeași interfață într-un browser (PC, telefon).
> VS Code și desktop rămân neschimbate ca funcționare.

---

## 0. Pe scurt

| Subiect | Recomandare |
|---|---|
| Rulare | O imagine Docker (`linux/amd64` + `linux/arm64`), un singur container, `docker compose` cu volume pentru proiecte și date. |
| Arhitectură | Gazdă nouă `WebHost` (implementează `HostAdapter`) + server `node:http` + `ws` care servește bundle-ul React și transportă exact aceleași mesaje `ExtensionMessage` / `WebviewMessage` prin WebSocket. Un `ChatController` per proiect, ca pe desktop. |
| Prima pornire | Parolă unică (one-time) generată aleator, afișată în consolă (`docker logs`) și în logul aplicației; pe disc se păstrează doar hash-ul ei. La prima autentificare utilizatorul își alege numele și parola. |
| Hash parole | **scrypt** din `node:crypto` (N=2^17, r=8, p=1), fără dependențe native. argon2id rămâne alternativa (vezi Decizii). |
| Sesiuni | JWT de acces HS256, **15 min**, în cookie `HttpOnly; Secure; SameSite=Strict`. Refresh token opac, rotit la fiecare folosire, cu detectarea reutilizării, **30 de zile**, păstrat doar ca hash. Revocare imediată prin `tokenVersion` + id de sesiune. |
| CSRF / WS | `SameSite=Strict` + verificarea antetului `Origin` pe toate cererile care modifică ceva **și** la upgrade-ul WebSocket. WS se autentifică cu același cookie. |
| Jail | Toate API-urile de fișiere și uneltele agentului sunt limitate la `ARZENO_PROJECTS_ROOT` (`/projects` în container). Aprobarea „în afara proiectului” nu poate ieși niciodată din rădăcină în modul server. Comenzile shell, serverele MCP, ripgrep și Chromium rulează ca utilizator separat `agent`, care nu poate citi `/data` (secretele). |
| Editor | **CodeMirror 6** (MIT, ușor, merge pe telefon) cu arbore de fișiere live (chokidar), etag la salvare și vedere de îmbinare la conflict. |
| VS Code | MVP: doar editorul integrat. Opțional, `code-server` ca serviciu separat în același compose, pe alt port / subdomeniu, cu parola lui, pe același volum de proiecte. Single sign-on prin proxy-ul Arzeno doar într-o fază ulterioară, dacă e nevoie. |
| Browser agent | Chromium headless în container. MVP: doar capturile de ecran existente din chat. Faza 3: **pagină „Browser” în UI care transmite tab-ul prin CDP `Page.startScreencast`** și trimite înapoi click-uri și taste. noVNC respins (greu, lent pe telefon). |
| Expunere | Recomandat în spatele unui reverse proxy cu HTTPS (Caddy / Traefik / nginx / reverse proxy-ul NAS-ului) sau doar prin VPN (Tailscale / WireGuard). HTTP simplu doar cu un flag explicit, pentru LAN. |
| Efort total | MVP utilizabil ≈ **11–14 zile de lucru**; cu editor, browser în UI și finisări ≈ **24–32 zile**. Detalii în §11. |

---

## 1. Ce există și ce refolosim

- **`src/host/HostAdapter.ts`** — contractul unei gazde: `postMessage`, `isUiVisible`, dialoguri (`confirm`, `pickPaths`,
  `pickItems`, `inputText`), fișiere (`openFile`, `revealFolder`, `showDiff`, `findFiles`), `storage` (stare + secrete),
  proiecte (`listProjects`, `switchProject`, `deleteProject` etc.). `kind` este azi `'vscode' | 'desktop'`.
- **`src/agent/ChatController.ts`** — independent de gazdă. Primește `WebviewMessage`, trimite `ExtensionMessage`. Când UI-ul nu e vizibil,
  aprobările cad pe `host.confirm` / `host.pickItems` (vezi liniile ~238, ~875–916).
- **`src/desktop/main.ts` + `DesktopHost.ts`** — modelul multi-proiect: un `ChatController` per folder, care continuă să ruleze
  în fundal; la schimbarea proiectului UI-ul se reîncarcă și trimite `webview-ready`. Acesta este modelul pe care îl copiem.
- **`src/desktop/preload.ts`** — expune `acquireVsCodeApi()` peste IPC. În web facem același truc peste WebSocket, deci
  **`App.tsx` nu trebuie să știe că rulează în browser** (excepție: `host-info.kind`, vezi §3.6).
- **`src/desktop/DesktopStorage.ts`** — `state.json` + `secrets.json` criptat cu Electron `safeStorage`, care nu există pe un server headless → înlocuit de `ServerStorage` (§3.5).
- **`src/settings.ts`** — `SettingsStore` scrie în `~/.arzeno` (setări, `workspaces/<id>/conversations.json`). Pe server, `HOME` al procesului
  server devine `/data/home`, deci totul ajunge în volumul de date fără să schimbăm `SettingsStore`.
- **`src/agent/arzeno/ArzenoToolExecutor.ts`** — `resolve()` respinge căile din afara proiectului, verifică legăturile simbolice prin `realpathSync`
  pe cel mai adânc strămoș existent și permite excepții: folderul temporar `~/.arzeno/temp`, alte proiecte deschise (citire, cu aprobare)
  și foldere aprobate de utilizator (`grantOutside`). În modul server, ultimele două trebuie limitate la rădăcina proiectelor (§5).
- **`src/agent/arzeno/ShellRunner.ts`** — `spawn` de shell cu `cwd` = proiectul. **Important:** shell-ul nu este „închis” de verificările de căi;
  `cat /etc/passwd` sau `cd ..` merg. Granița reală pentru shell va fi containerul + utilizatorul separat (§5.3).
- **`src/agent/browser/`** — `BrowserSession` lansează Chrome/Edge/Chromium cu `--remote-debugging-port=0` și un profil în
  `~/.arzeno/browser-profile`; `ARZENO_BROWSER` și `ARZENO_BROWSER_HEADLESS` există deja (pentru teste) și sunt exact ce ne trebuie în container.
- **`webpack.config.js`** — configurații numite (`extension`, `webview`, `desktop-main`, `desktop-preload`). Adăugăm `server` și `web-ui`.
- **Teste** — vitest în `tests/` (`chatController.test.ts`, `arzenoTools.test.ts`, `browserTool*.test.ts` etc.).

---

## 2. Model de amenințări și principii

Agentul **rulează comenzi și scrie fișiere**. Cine se autentifică are, practic, un shell în container. De aici:

1. **Atacator din rețea, neautentificat** (LAN, Internet dacă e expus) — cel mai important. Apărare: autentificare pe *fiecare* rută HTTP și WS,
   default deny în router, rate limiting, HTTPS, CSRF/Origin, cookie-uri HttpOnly, CSP strict.
2. **Agent păcălit (prompt injection)** dintr-un README, o pagină web, o dependență. Poate încerca să iasă din rădăcina proiectelor, să citească
   secretele (cheile API, cheia JWT, hash-ul parolei), să atace alte servicii din LAN (SSRF). Apărare pe straturi:
   - **L1** jail logic în uneltele de fișiere (căi, symlink-uri, TOCTOU) — §5.1–5.2;
   - **L2** containerul: vede doar `/projects`, `/data`, `/agent-home`; fără socket Docker, fără `--privileged`, capabilități reduse;
   - **L3** utilizator Unix separat `agent` pentru tot ce lansează agentul; `/data` este `0700` și nu îi aparține.
3. **XSS în UI** prin conținut din proiecte (markdown, SVG, HTML). Pe origin-ul Arzeno, XSS = execuție de cod pe server. Apărare: CSP fără
   `unsafe-eval`/scripturi inline, fișierele brute servite cu `Content-Disposition: attachment` + `CSP: sandbox`, previzualizări de aplicații
   (dev servers) **niciodată** pe același origin (§8.5).

Principii: *default deny*; secretele nu apar în loguri (singura excepție: parola unică de la prima pornire); un singur cont (MVP);
comportamentul VS Code / desktop nu se schimbă — orice cod comun nou are valoarea implicită egală cu comportamentul de azi.

---

## 3. Arhitectura gazdei web

```
 Browser (PC / telefon)                         Container "arzeno"
 ┌───────────────────────────┐     HTTPS      ┌──────────────────────────────────────────────────────────┐
 │ WebShell (React)          │◄──────────────►│ node:http  ── static /assets, /api/auth/*, /api/projects/*│
 │  ├─ App (chat, neschimbat)│   WebSocket    │   └─ ws /ws ── AuthGate ── ProjectHub                     │
 │  ├─ FileTree + Editor     │◄──────────────►│        ├─ WebHost(proj A) ── ChatController ── ArzenoAgent│
 │  ├─ BrowserView           │                │        ├─ WebHost(proj B) ── ChatController ── …          │
 │  └─ Dialogs, Login, Setup │                │        ├─ FileService + FileWatcher (jail)                │
 └───────────────────────────┘                │        └─ BrowserStream (CDP screencast)                   │
                                              │ copii ca uid "agent": bash, MCP, rg, git, chromium         │
                                              └──────────────────────────────────────────────────────────┘
                                                volume: /projects  /data (0700, server)  /agent-home (agent)
```

### 3.1 Structura codului (nou)

```
src/server/
  main.ts              intrare: citește env, pregătește /data, pornește HTTP + WS, banner-ul de prima pornire
  cli.ts               `arzeno-server reset-password | rotate-keys | print-config`
  http/Router.ts       router minimal; fiecare rută declară explicit { public?: true }, altfel cere autentificare
  http/security.ts     anteturi (CSP, HSTS, frame-ancestors, nosniff, Referrer-Policy), verificare Origin, limite de corp
  auth/PasswordHash.ts scrypt + comparare în timp constant
  auth/Tokens.ts       semnare/verificare JWT (biblioteca `jose`), refresh tokens
  auth/AuthService.ts  prima pornire, setup, login, refresh, logout, logout-all, schimbare parolă
  auth/RateLimiter.ts  per IP și per cont
  WebHost.ts           implementează HostAdapter pentru un proiect
  ProjectHub.ts        proiectele din rădăcină, controllerele, socket-urile abonate
  ServerStorage.ts     HostStorage: state.json + secrete criptate AES-256-GCM
  RootJail.ts          rezolvarea căilor în rădăcină (folosit de FileService și de executor)
  FileService.ts       arbore, citire/scriere cu etag, upload/download, operații
  FileWatcher.ts       chokidar per proiect deschis, evenimente grupate
  BrowserStream.ts     screencast CDP + input (faza 3)
  AgentProcess.ts      `spawnAsAgent()` — uid/gid/HOME/env pentru tot ce lansează agentul
src/web/
  main.tsx             bridge-ul `acquireVsCodeApi` peste WS + montează WebShell
  bridge.ts            WebSocket cu reconectare, heartbeat, canale `chat` / `srv`
  WebShell.tsx         layout: proiecte | fișiere | editor | chat | browser (pe telefon: tab-uri jos)
  Login.tsx, FirstRun.tsx, HostDialogs.tsx, FileTree.tsx, Editor.tsx, BrowserView.tsx, ProjectsPage.tsx
src/types/server.ts    mesajele specifice serverului (ServerToUi / UiToServer)
```

Framework HTTP: **`node:http` + `ws`** (deja dependență), fără Express/Fastify — rutele sunt puține, iar proiectul preferă puține dependențe.
Dependențe noi la runtime: `jose` (JWT, JS pur, fără dependențe), `chokidar` (watch), pachetele `@codemirror/*` (doar în bundle-ul web).

### 3.2 Transportul: `acquireVsCodeApi` peste WebSocket

`src/web/bridge.ts` definește `window.acquireVsCodeApi()` exact ca `preload.ts`: `postMessage(msg)` trimite `{ch:'chat', msg}` pe WS,
iar mesajele `{ch:'chat', msg}` primite devin evenimente `window.message`. `getState/setState` folosesc `sessionStorage` (per tab).
Mesajele specifice serverului circulă pe canalul `{ch:'srv', …}` și sunt tratate doar de `WebShell` (nu ajung în `ChatController`).

- Un WS per tab de browser, legat de un proiect: `wss://host/ws?project=<nume>`. Schimbarea proiectului = navigare la `/?project=<nume>`
  (reîncărcare, exact ca pe desktop, unde `openFolder` reîncarcă fereastra și UI-ul trimite `webview-ready`).
- Mai multe tab-uri / dispozitive pe același proiect: `WebHost.postMessage` trimite la **toate** socket-urile abonate; prima aprobare câștigă.
- Heartbeat ping/pong la 25 s; un socket fără pong în 60 s este închis. `isUiVisible()` = există cel puțin un socket deschis pe proiect.
- La reconectare: `webview-ready` → `controller.onUiOpened()` retrimite starea. **De verificat la implementare** că o cerere de aprobare /
  întrebare / plan aflată în așteptare este retrimisă la `webview-ready` (telefonul adormit pierde socket-ul); dacă nu, o adăugăm în
  `ChatController` fără să schimbăm comportamentul pe desktop.
- `maxPayload` WS: 50 MB (atașamentele vin base64 prin `attach-file-data`). Cadrele binare sunt folosite doar pentru screencast.

### 3.3 Proiectele sub rădăcină (maparea modelului desktop)

| Desktop (`main.ts`) | Server |
|---|---|
| Lista în `state.json` (`desktop.projects`), foldere adăugate cu dialogul OS | **Lista = subfolderele directe ale `ARZENO_PROJECTS_ROOT`** (citite live), fără cele care încep cu `.` și fără symlink-uri care ies din rădăcină. |
| `add()` → dialog de folder | „Proiect nou”: dialog în pagină cu nume (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`) și opțional `git clone <url https>` (rulat ca `agent`). |
| `switchTo()` | Navigare la `/?project=<nume>`. |
| `remove()` (scoate din listă) | Nu are sens (lista e folderul); devine „ascunde din bară” / fixare (preferință în `state.json`). |
| `deleteProject()` (istoric) | Neschimbat: `deleteStoredConversations()`. Separat, „Șterge folderul”: confirmare prin tastarea numelui, mutare în `/projects/.arzeno-trash/<nume>-<dată>` (același volum → `rename`), curățată după 7 zile. |
| Un `ChatController` per proiect, rulează în fundal | Identic, creat la prima deschidere. **Diferență:** închiderea browserului nu oprește agentul (pe desktop închiderea ferestrei îl oprește). |
| `otherProjects` (citire cu aprobare) | Celelalte proiecte din rădăcină — fluxul existent rămâne, fiindcă sunt în interiorul rădăcinii. |
| Redenumire | Nouă: doar când agentul nu lucrează; `workspaceIdFor(path)` se schimbă, deci mutăm `~/.arzeno/workspaces/<vechi>` în `<nou>` și actualizăm `workspace.json`. |

### 3.4 Dialogurile Electron → dialoguri în pagină

`WebHost` implementează metodele de dialog printr-un protocol cerere/răspuns pe canalul `srv`:

```ts
// server → UI
{ type: 'host-dialog', id, project, kind: 'confirm',     message, detail, action }
{ type: 'host-dialog', id, project, kind: 'pick-items',  title, placeHolder, items, canPickMany }
{ type: 'host-dialog', id, project, kind: 'input-text',  title, prompt }
{ type: 'host-dialog', id, project, kind: 'pick-paths',  files, folders, many, title }   // arbore limitat la rădăcină
{ type: 'host-dialog-closed', id }                                                       // a răspuns alt tab
{ type: 'toast', level, message }                                                       // notify()
// UI → server
{ type: 'host-dialog-answer', id, result }   // boolean | number[] | string | string[] | null (anulat)
```

- Dialogurile în așteptare se păstrează în `ProjectHub`; sunt trimise tuturor socket-urilor conectate (cu numele proiectului, ca pe desktop
  unde un proiect din fundal întreabă printr-un dialog) și **retrimise la conectare**. Dacă nimeni nu e conectat, agentul așteaptă
  (opțional, mai târziu: notificare Web Push).
- `pickPaths` (atașează fișiere / folder, instalare skill locală): un selector-arbore al rădăcinii; căile returnate sunt verificate din nou cu
  `RootJail` pe server. Fișierele de pe dispozitivul utilizatorului se încarcă prin fluxul existent `attach-file-data` (drag & drop / input file).
- `openFile` → deschide în editorul integrat (`srv: open-file`); `revealFolder` → selectează în arbore (căile din afara rădăcinii, ex.
  folderul de agenți din `~/.arzeno`, primesc un toast „nu e disponibil pe server”; agenții și skill-urile se gestionează din Setări).
  `showDiff` → tab de diff în editor (`@codemirror/merge`). `findFiles` → `globFiles` ca pe desktop.
  `openDocuments` / `activeEditor` → tab-urile și cursorul editorului web (faza 2; în MVP `[]` / `undefined`, ca pe desktop).

### 3.5 Stocare și secrete (`ServerStorage`)

```
/data                      0700, proprietar server (root în container)
  auth.json                { version, username, passwordHash, tokenVersion, firstRun: { otpHash, createdAt } | null }
  sessions.json            refresh tokens: { id, hash(sha256), family, createdAt, lastUsedAt, expiresAt, userAgent, ip }
  state.json               HostStorage (ca pe desktop)
  secrets.enc.json         cheile API ale providerilor: AES-256-GCM, IV aleator per valoare, tag verificat
  secrets/jwt.key          32 octeți aleatori (0600)
  secrets/master.key       32 octeți, doar dacă nu e dată ARZENO_SECRET_KEY_FILE
  home/.arzeno/…         HOME=/data/home pentru procesul server → SettingsStore, conversații, skills, agenți
  logs/arzeno.log          rotit (5 × 10 MB)
/agent-home                proprietar agent: profil browser, cache npm/pip, .gitconfig, tmp/ (temp-ul agentului, atașamente)
```

- **Cheia de criptare:** `ARZENO_SECRET_KEY_FILE` (Docker secret, în afara volumului de date) dacă există; altfel `secrets/master.key`
  generată la prima pornire. Onest: cu cheia pe același volum, criptarea protejează doar o copie scăpată a fișierului `secrets.enc.json`;
  protecția reală vine din `0700` + utilizatorul separat `agent`. Dacă decriptarea eșuează (cheie greșită), secretele sunt tratate ca lipsă,
  niciodată scrise în clar (aceeași regulă ca `DesktopStorage`).
- Scrieri atomice (`.tmp` + `rename`), ca `DesktopStorage.writeJson`; fișiere `0600`.
- Căile `~/.arzeno/temp` (`TEMP_ROOT` din executor, `DocumentReader`) trebuie să fie accesibile shell-ului agentului → variabilă nouă
  `ARZENO_AGENT_TEMP` (implicit neschimbat: `~/.arzeno/temp`), în container `/agent-home/tmp`.

### 3.6 Modificări mici în codul comun (fără efect pe VS Code / desktop)

- `HostAdapter.kind`: `'vscode' | 'desktop' | 'web'`; `host-info.kind` la fel. `ChatController.hostName` pentru `'web'`: „the Arzeno web app on a server”.
- `App.tsx:1727` — `hostInfo.kind !== 'desktop'` devine „nu are bară de proiecte” (`'vscode'`), deci `'web'` primește aceeași bară ca desktop.
- `ArzenoToolExecutorOptions`: `jailRoot?`, `allowOutsideGrants?` (implicit `true`), `agentTempRoot?` — §5.
- `ShellRunner.spawnShell`, `McpBridge`, `Ripgrep`, `BrowserSession`: un hook opțional `spawnOptions()` (uid/gid/env), implicit gol.
- `BrowserSession`: profilul din `ARZENO_BROWSER_PROFILE` (există deja) și `ARZENO_BROWSER_ARGS` (flag-uri suplimentare).
- `Logger`: ieșire și pe stdout când rulează pe server + filtru de redactare (`Authorization`, `Cookie`, `apiKey`, `sk-…`).

---

## 4. Autentificare

### 4.1 Prima pornire (ca Jenkins / Portainer)

1. La pornire, dacă `auth.json` nu are cont: se generează o parolă unică de 20 de caractere din alfabetul Crockford base32
   (`crypto.randomBytes`, ≈100 biți), grupată `XXXX-XXXX-XXXX-XXXX-XXXX`. Pe disc se scrie **doar** `sha256` al ei (entropia mare face
   inutil un hash lent) + data creării.
2. Banner pe stdout (adică `docker logs arzeno`) și în `logs/arzeno.log` — singurul secret permis vreodată în loguri:
   ```
   ================================================================
    Arzeno first-run setup
    One-time password:  7K2M-Q9XD-4HRT-B8WN-3PZE
    Open https://arzeno.example.com and enter it to create your account.
    It stops working once the account exists, and a restart replaces it.
   ================================================================
   ```
3. Cât timp nu există cont, **fiecare repornire generează o parolă nouă** (cea veche e invalidată). Nu expiră altfel.
4. UI: ecranul „Configurare inițială” cere parola unică → `POST /api/auth/first-run` → server-ul emite un JWT de 10 minute cu `scope: 'setup'`
   (cookie separat), valabil doar pentru `POST /api/auth/setup`.
5. Utilizatorul alege nume (3–32, `[a-z0-9._-]`) și parolă (min. 12, max. 256 caractere, diferită de nume, fără reguli de compoziție — NIST
   800-63B; avertizare dacă e foarte slabă). Server-ul scrie contul, șterge `firstRun`, autentifică direct utilizatorul.
6. Parolă uitată: `docker exec arzeno arzeno-server reset-password` → șterge contul, revoca toate sesiunile, generează și afișează o nouă
   parolă unică. Cine are acces la `docker exec` are oricum control total.

### 4.2 Hash-ul parolei

**scrypt** din `node:crypto`: `N=2^17, r=8, p=1` (parametrii OWASP; ~128 MiB RAM, ~0,3–0,6 s pe un NAS ARM), sare de 16 octeți, cheie de
64 de octeți, `maxmem` 256 MiB, format `scrypt$17$8$1$<salt b64>$<hash b64>` ca parametrii să poată crește ulterior (rehash transparent la login).
Comparare cu `crypto.timingSafeEqual`; pentru utilizator inexistent se calculează un hash fals (fără enumerare de utilizatori, același mesaj de eroare).
De ce nu argon2id: e preferatul OWASP, dar cere modul nativ (`argon2`) care complică bundle-ul webpack și imaginile multi-arch; scrypt e
în Node, sigur cu acești parametri. (Decizie D2.)

### 4.3 Tokenuri

| | Acces | Refresh |
|---|---|---|
| Format | JWT HS256 (`jose`), `alg` fixat la verificare | 32 octeți aleatori (opac), pe disc doar `sha256` |
| Durată | 15 min (`ARZENO_ACCESS_TOKEN_MINUTES`) | 30 de zile alunecătoare (`ARZENO_SESSION_DAYS`); fără „ține-mă minte”: cookie de sesiune + 12 h |
| Claims | `iss=arzeno, sub, sid, tv, scope, iat, exp` | — |
| Cookie | `__Host-arzeno_at`; `HttpOnly; Secure; SameSite=Strict; Path=/` | `__Secure-arzeno_rt`; `HttpOnly; Secure; SameSite=Strict; Path=/api/auth` |
| Rotație | — | La fiecare `POST /api/auth/refresh` se emite unul nou; reutilizarea unuia vechi revocă toată familia (furt detectat). |

- **Cookie, nu `Authorization` + localStorage:** cookie-ul HttpOnly nu poate fi citit de un eventual XSS, iar browserele nu pot pune antete
  pe un WebSocket — cookie-ul ajunge automat la upgrade. `Authorization: Bearer` va fi acceptat doar pentru tokenuri API viitoare (nu în MVP).
- **Secretul JWT:** `secrets/jwt.key`, generat la prima pornire. `arzeno-server rotate-keys` îl regenerează (toți sunt delogați).
- **Logout:** șterge sesiunea refresh și cookie-urile; id-ul sesiunii intră într-o listă de revocare în memorie până expiră tokenul de acces;
  socket-urile acelei sesiuni sunt închise imediat.
- **Logout peste tot / schimbare parolă:** `tokenVersion++` în `auth.json` → orice JWT cu `tv` vechi e respins la următoarea cerere; toate
  sesiunile refresh se șterg; toate socket-urile se închid.
- **Client:** la `401` pe orice `fetch`, un singur refresh în zbor, apoi reîncercare; dacă refresh-ul eșuează → ecranul de login.
- **Lista de dispozitive** (`GET /api/auth/sessions`, revocare individuală): faza 4.

### 4.4 CSRF, Origin, anteturi

- `SameSite=Strict` **nu ajunge singur**: alt serviciu de pe același NAS (alt port, ex. `code-server`) este „same-site”. Prin urmare:
  orice cerere non-GET și **orice upgrade WS** trebuie să aibă `Origin` egal cu `ARZENO_PUBLIC_URL` (sau, dacă nu e setat, cu `Host`-ul cererii).
  Altfel 403. Plus antet obligatoriu `X-Arzeno: 1` pe `fetch`-urile care modifică (forțează preflight CORS, pe care nu-l permitem).
- `GET`-urile nu modifică nimic (regulă în router + test).
- Anteturi: `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
  connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Strict-Transport-Security` când e HTTPS, `Cache-Control: no-store` pe `/api`.

### 4.5 Rate limiting

În memorie (un singur proces): per IP — 10 eșecuri / 15 min → 429 timp de 15 min; per cont — după 5 eșecuri consecutive, întârziere
dublată de la 1 s până la 60 s (oprește atacurile distribuite); parola unică — 5 încercări / 15 min per IP. Antetul `X-Forwarded-For`
este crezut doar cu `ARZENO_TRUST_PROXY=1`. Încercările eșuate se loghează fără parolă.

### 4.6 Autentificarea WebSocket

La upgrade: cookie de acces valid + `Origin` corect + proiectul există în rădăcină → altfel `401`/`403` înainte de handshake. Conexiunea reține
`sid` și `tv`; la 60 s server-ul verifică dacă sesiunea mai există și `tv` e neschimbat (altfel închide cu codul `4401`, iar clientul face
refresh și se reconectează). Expirarea tokenului de acces nu închide un socket activ (o rulare lungă a agentului nu e întreruptă), dar revocarea da.

### 4.7 Rute

```
public:   GET /healthz · GET / · GET /assets/* · GET /api/auth/state
          POST /api/auth/first-run · POST /api/auth/setup (cookie setup) · POST /api/auth/login · POST /api/auth/refresh
auth:     POST /api/auth/logout · POST /api/auth/logout-all · POST /api/auth/password
          GET|POST /api/projects · PATCH|DELETE /api/projects/:p
          GET /api/projects/:p/tree · GET|PUT /api/projects/:p/file · GET /api/projects/:p/raw
          POST /api/projects/:p/fs · POST /api/projects/:p/upload
          GET /ws (upgrade)
```

Router-ul cere autentificare implicit; o rută e publică doar cu `{ public: true }`. Un test enumeră tabela de rute și verifică `401`
pentru fiecare rută neautentificată.

---

## 5. Jail-ul rădăcinii de proiecte

### 5.1 Uneltele agentului (`ArzenoToolExecutor`)

- `root` rămâne proiectul activ (`/projects/<nume>`), iar opțiunea nouă `jailRoot` = `/projects`.
- Modul server (`allowOutsideGrants: false`): `outsideAccessFor()` și `resolve()` refuză **fără să mai întrebe** orice cale din afara `jailRoot`
  (mesaj către model: „Only files under /projects are accessible on this server”). Calea către alte proiecte din rădăcină rămâne pe fluxul
  `otherProjectFor()` (citire cu aprobare), deci aprobarea „în afara proiectului” **nu mai poate ieși din rădăcină**.
- Excepție explicită: temp-ul agentului (`/agent-home/tmp`).
- Verificarea symlink-urilor existentă (realpath pe strămoșul existent) se aplică și față de `jailRoot`.
- Căutarea JS (fallback-ul fără ripgrep) nu urmează symlink-urile în modul server.

### 5.2 TOCTOU (symlink schimbat între verificare și deschidere)

Agentul poate rula în paralel `ln -s /data x` și apoi `write_file x/...`. Procesul server are drepturi mari, deci o cursă câștigată ar scrie
în `/data`. Remediere, doar pe Linux și doar în modul server: un modul `JailedFs` folosit de executor și de `FileService`:

1. `open(path, O_NOFOLLOW | …)` (fără urmarea symlink-ului final);
2. `readlink('/proc/self/fd/<fd>')` → calea reală a inode-ului deschis; dacă nu e sub `realpath(jailRoot)`, se închide și se refuză;
3. citirea / scrierea se fac pe descriptor (`fs.readSync`/`writeSync`/`ftruncate`), nu din nou pe cale.

Pentru `mkdir`/`rename`/`rm` se verifică la fel părintele deschis. Rămâne o fereastră mică în care un fișier gol ar putea fi creat în afara
rădăcinii și apoi șters — documentată și acoperită de stratul L3. Pe Windows/macOS (desktop) comportamentul rămâne cel de azi.

### 5.3 Procesele lansate de agent: utilizatorul `agent`

- `AgentProcess.spawnAsAgent()` setează `uid`/`gid` = `PUID`/`PGID` (implicit 1000, ca imaginile linuxserver.io, ca fișierele de pe NAS
  să aibă proprietarul utilizatorului), `HOME=/agent-home`, un `env` filtrat (fără variabilele `ARZENO_*` și fără secrete), `cwd` în proiect.
- Folosit de `ShellRunner` (inclusiv shell-urile de fundal), `McpBridge` (servere MCP stdio), `Ripgrep`, `git clone` și Chromium.
- Procesul server rulează ca root **în container**, cu `cap_drop: ALL` și doar `CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL`,
  `no-new-privileges`. Uid-ul `agent` nu poate citi `/data` (`0700`), nu poate trimite semnale procesului server și nu îl poate inspecta
  (`/proc/<pid>/environ`, `ptrace`) — de aceea secretele nu se pun în variabile de mediu, ci în fișiere (`*_FILE`).
- Fișierele create de server în proiecte (editor, unelte agent) primesc `chown PUID:PGID`, ca shell-ul agentului să le poată modifica.
- Varianta mai simplă (tot ca un singur uid) e posibilă, dar atunci un agent păcălit poate citi cheile API și cheia JWT. (Decizie D1.)

### 5.4 Rețea (SSRF)

Agentul poate ajunge, prin `web_fetch`, browser sau `curl`, la serviciile din LAN (panoul NAS-ului, routerul). MVP: documentat + opțiune
`ARZENO_BLOCK_PRIVATE_NETWORKS=1` pentru `web_fetch` și navigarea browserului (blochează 10/8, 172.16/12, 192.168/16, 169.254/16, ::1,
fc00::/7, cu excepția hosturilor din `ARZENO_ALLOWED_HOSTS`, ex. serverul llama.cpp). Shell-ul nu poate fi filtrat așa; pentru izolare reală
de rețea: rețea Docker separată + proxy de ieșire (în afara MVP).

---

## 6. Arbore de fișiere live și editare manuală

### 6.1 Editor: CodeMirror 6 vs Monaco

| | **CodeMirror 6** | Monaco |
|---|---|---|
| Licență | MIT | MIT |
| Greutate | modular; ~150–250 KB gzip cu setup de bază, limbajele se încarcă la cerere | ~0,8–1 MB gzip + web workers |
| Telefon / touch | suport bun (tastatură mobilă, selecție) | **nu este suportat oficial pe mobil** |
| CSP | fără `eval`, fără workers | workers (`worker-src blob:`), mai greu de închis |
| Diff / merge | `@codemirror/merge` | diff editor excelent |
| Senzație „VS Code” | mai puțin (fără IntelliSense) | da |

**Recomandare: CodeMirror 6**, fiindcă telefonul e cerință, iar pentru experiența VS Code completă există opțiunea `code-server` (§7).
Pachete: `@codemirror/view, state, commands, search, language, language-data, autocomplete, lint, merge` + temă.
Editorul e doar în bundle-ul `web-ui` (VS Code și desktop nu-l încarcă), cu `import()` la prima deschidere a unui fișier.

### 6.2 API

```
GET  /api/projects/:p/tree?dir=src         un nivel (încărcare leneșă): name, type, size, mtime, symlink, ignored
GET  /api/projects/:p/file?path=src/a.ts   { content, etag, eol: 'lf'|'crlf', bom, size, kind: 'text'|'binary'|'image'|'too-large' }
PUT  /api/projects/:p/file?path=…          If-Match: <etag>  → 200 { etag } | 412 { etag, content } (s-a schimbat pe disc)
POST /api/projects/:p/fs                   { op: 'create-file'|'mkdir'|'rename'|'delete', path, to? }   (delete → coș)
GET  /api/projects/:p/raw?path=…           download; imagini inline; orice altceva `attachment` + `CSP: sandbox`
POST /api/projects/:p/upload?dir=…         streaming, limită ARZENO_MAX_UPLOAD_MB (implicit 100)
WS   srv: { type: 'fs-events', project, events: [{ kind: 'add'|'change'|'unlink'|'addDir'|'unlinkDir', path }] }
```

Toate căile trec prin `RootJail` + `JailedFs`. `etag` = `sha1(conținut)` (+ `mtime`/`size` pentru verificarea rapidă).

### 6.3 Watch live

`chokidar` 4 (JS pur) doar pe proiectul deschis de cel puțin un client, cu `ignored` pentru `.git/objects`, `node_modules`, `dist`, `out`, `.next`
etc. (folderele ignorate apar în arbore, dar se încarcă doar la expandare și nu sunt urmărite). Evenimentele se grupează la 150 ms.
`ARZENO_WATCH_POLLING=1` pentru volume NFS/SMB, unde inotify nu funcționează. Watcher-ul se oprește când ultimul client pleacă.
Limita `fs.inotify.max_user_watches` este a kernelului gazdei — documentată.

### 6.4 Conflicte cu agentul

- Fișier deschis fără modificări locale + se schimbă pe disc → reîncărcare automată, cu un semn „modificat de agent” și diff-ul ultimei schimbări.
- Fișier cu modificări nesalvate + se schimbă pe disc → bandă „S-a schimbat pe disc”: *Compară* (vedere merge cu 3 butoane: păstrează-le pe
  ale mele / ia versiunea de pe disc / îmbină), *Reîncarcă*, *Suprascrie*.
- Salvare cu etag vechi → `412` → aceeași vedere merge (nu se pierde nimic în tăcere).
- Agentul are deja verificarea „ai citit fișierul înainte?” (`checkFreshRead`): după ce utilizatorul salvează, următoarea editare a agentului
  îl obligă să recitească fișierul. Suplimentar, cardul de aprobare a unei editări arată „ai modificări nesalvate în acest fișier” când e cazul.
- `CodeMirror` normalizează finalurile de linie la `\n` → la salvare refacem `CRLF` și BOM-ul dacă fișierul le avea.

### 6.5 Fișiere mari sau binare

- Binar = octet NUL în primii 8 KB sau UTF-8 invalid. Imaginile (png/jpg/gif/webp/avif) se previzualizează; SVG **doar ca text sau download**
  (poate conține scripturi); restul: „fișier binar, N KB — Descarcă”.
- \> 2 MB: deschis read-only, fără evidențiere de sintaxă, cu „Editează oricum”. \> 20 MB: doar download. Limitele sunt configurabile.

---

## 7. Integrarea VS Code (opțională)

| Opțiune | Efort | Pro | Contra |
|---|---|---|---|
| A. Doar editorul integrat | 0 | simplu, o singură autentificare | nu e VS Code |
| **B. `code-server` alături, pe alt port / subdomeniu, cu parola lui** | ~0,5 zile (compose + documentație) | VS Code complet, zero cod în Arzeno, robust | a doua autentificare; trebuie și el în spatele HTTPS |
| C. `code-server` (`--auth none`) doar în rețeaua internă Docker, proxiat de Arzeno la `/vscode/` cu JWT-ul Arzeno | 2–3 zile | o singură autentificare | proxy HTTP+WS de întreținut, căi de bază, risc dacă portul ajunge expus |
| D. `openvscode-server` | ca B | upstream mai apropiat de VS Code | autentificare doar prin connection token în URL |

**Recomandare: A în MVP + B documentat în `docker-compose.yml` ca profil opțional (`--profile vscode`)**: aceeași imagine
`codercom/code-server` (versiune fixată), `user: PUID:PGID`, același volum `/projects`, `PASSWORD`/`HASHED_PASSWORD` dintr-un fișier `.env`,
publicat doar pe `127.0.0.1` și expus prin reverse proxy pe `code.exemplu.ro`. C doar dacă după folosire se dovedește că a doua parolă deranjează.
Bonus: extensia Arzeno (`.vsix`) se poate instala chiar în `code-server`.

---

## 8. Browserul agentului

### 8.1 Headless în container

Imaginea include `chromium` din Debian (amd64 + arm64) și fonturi (`fonts-liberation`, `fonts-noto-color-emoji`, `fonts-noto-cjk` opțional).
`ARZENO_BROWSER=/usr/bin/chromium`, `ARZENO_BROWSER_HEADLESS=1`, `ARZENO_BROWSER_PROFILE=/agent-home/browser-profile` (variabile deja existente),
plus `ARZENO_BROWSER_ARGS="--disable-dev-shm-usage --disable-gpu"`, `shm_size: 1gb`. Lansat ca `agent`.

Sandbox-ul Chromium cere namespace-uri de utilizator, pe care profilul seccomp implicit Docker le blochează adesea. Implicit propunem
`--no-sandbox` (practica uzuală în containere; atenuat de uid-ul `agent` + container) și documentăm varianta cu profil seccomp pentru sandbox. (Decizie D7.)

Portul CDP rămâne pe `127.0.0.1` în container; nu se publică niciodată.

### 8.2 Opțiuni de afișare pentru utilizator

| | Efort | Interacțiune (click, scris, login, „alege element”) | Telefon | Observații |
|---|---|---|---|---|
| **(c) Doar capturile din chat** | 0 (există) | nu | da | `pickElement`, „deschide browserul” și „autentifică-te tu în fereastră” nu funcționează |
| **(a) Pagină „Browser” cu `Page.startScreencast` + input CDP** | 4–6 zile | da | da | refolosește conexiunea CDP existentă, fără procese noi; limite: `<select>` nativ, dialoguri de fișiere, clipboard |
| (b) Xvfb + x11vnc + noVNC | 3–4 zile + întreținere | da, fidelitate completă | slab | +~150 MB, 3 procese de supravegheat, VNC trebuie proxiat prin JWT, scalare proastă pe telefon |
| (d) Browserul clientului | foarte mare | — | — | o pagină web nu poate controla browserul local prin CDP; ar trebui o extensie de browser separată, iar serverele de dezvoltare din container nu sunt accesibile clientului |

**Recomandare: (c) în MVP, (a) în faza 3.** noVNC e mai greu și mai prost pe telefon; (d) e alt produs.

### 8.3 Proiectarea (a)

- Server (`BrowserStream`): când un client se abonează (`srv: browser-watch on`), `Page.startScreencast { format: 'jpeg', quality: 60,
  maxWidth: 1280, maxHeight: 900 }` pe tab-ul activ; fiecare `Page.screencastFrame` este decodat din base64 și trimis ca **cadru WS binar**
  (antet mic: tab, lățime, înălțime, `pageScaleFactor`, `offsetTop`), urmat de `Page.screencastFrameAck`. Stop când nu mai e niciun abonat;
  urmărește schimbarea tab-ului activ.
- Client (`BrowserView`): `<canvas>`; mouse/touch/rotiță convertite în pixeli CSS → `Input.dispatchMouseEvent`; tastatura → `Input.dispatchKeyEvent`;
  textul (inclusiv tastatura de pe telefon, IME) printr-un `<input>` ascuns → `Input.insertText`. Bară URL, înapoi/înainte/reîncarcă, lista de tab-uri.
- Dialogurile JS (`Page.javascriptDialogOpening`) apar ca dialoguri în pagină; descărcările → `/agent-home/downloads`.
- `show()` / butonul „Deschide browserul” (există) deschid pagina Browser în loc de `Page.bringToFront`; `pickElement` funcționează fiindcă
  click-ul utilizatorului ajunge în pagină prin input CDP. Animațiile și rama Arzeno existente rămân vizibile în flux.
- Viewport fix 1280×900 (coordonatele capturilor agentului rămân valabile), scalat în client.

### 8.4 Ce rămâne cu (c) în MVP

Uneltele browserului funcționează headless; capturile apar în chat ca acum. Butonul „Deschide browserul” și „alege element” afișează
„disponibil în faza Browser”. În modul web, promptul de sistem nu mai spune „cere utilizatorului să se autentifice în fereastra browserului”.

### 8.5 Previzualizarea serverelor de dezvoltare (faza 4)

Agentul pornește `npm run dev` pe portul 5173 **în container**; utilizatorul vrea să vadă aplicația. Proxy autentificat, dar **pe alt origin**
(port separat `ARZENO_PREVIEW_PORT` sau subdomeniu wildcard `*.preview.exemplu.ro`) — niciodată sub `/preview` pe origin-ul Arzeno, fiindcă
JavaScript-ul aplicației ar putea apela API-ul Arzeno cu cookie-urile utilizatorului. Cookie de previzualizare separat, de scurtă durată.

---

## 9. Build, Docker, reverse proxy

### 9.1 Webpack și scripturi

```js
// webpack.config.js — două configurații noi
const serverConfig = { name: 'server', target: 'node', entry: { main: './src/server/main.ts', cli: './src/server/cli.ts' },
  output: { path: path.resolve(__dirname, 'out/server'), libraryTarget: 'commonjs2', filename: '[name].js' },
  externals: { ...wsOptional }, plugins: [singleBundle()], resolve: { extensions: ['.ts', '.js'] }, module: { rules: [tsRule] },
  node: { __dirname: false, __filename: false } };
const webUiConfig = { name: 'web-ui', target: 'web', entry: { web: './src/web/main.tsx' },
  output: { path: path.resolve(__dirname, 'out/web/assets'), publicPath: '/assets/', filename: '[name].[contenthash].js' }, … };
```

```jsonc
"build:server": "webpack --mode production --config-name server --config-name web-ui",
"server":       "npm run build:server && node out/server/main.js",
"docker:build": "docker build -t arzeno-server:dev ."
```

`scripts/publish.js` primește mai târziu ținta `docker` (`docker buildx build --platform linux/amd64,linux/arm64 --push`). Un test verifică
faptul că bundle-ul `server` nu importă `electron` sau `vscode`.

### 9.2 Dockerfile (schiță)

```dockerfile
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:server && npm prune --omit=dev

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      tini ca-certificates bash git openssh-client ripgrep curl procps \
      chromium fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/out/server ./out/server
COPY --from=build /src/out/web ./out/web
COPY docker/entrypoint.sh /usr/local/bin/arzeno-entrypoint
COPY docker/arzeno-server /usr/local/bin/arzeno-server
ENV ARZENO_PROJECTS_ROOT=/projects ARZENO_DATA_DIR=/data ARZENO_AGENT_HOME=/agent-home \
    ARZENO_PORT=8765 HOME=/data/home \
    ARZENO_BROWSER=/usr/bin/chromium ARZENO_BROWSER_HEADLESS=1 ARZENO_BROWSER_PROFILE=/agent-home/browser-profile
EXPOSE 8765
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:8765/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/arzeno-entrypoint"]
```

`entrypoint.sh`: creează grupul/utilizatorul `agent` cu `PGID`/`PUID`, creează `/data` (`0700`, root) și `/agent-home` (agent), **nu** face
`chown -R` pe `/projects` (poate fi uriaș; doar avertizează dacă rădăcina nu e scriibilă de `PUID`), apoi `exec node /app/out/server/main.js`.
Imaginea de bază nu are compilatoare; o variantă `-full` (python3, build-essential, dotnet etc.) e o decizie separată (D8).

### 9.3 `docker-compose.yml` (exemplu)

```yaml
services:
  arzeno:
    image: ghcr.io/dumitruiuga/arzeno-server:1     # sau build: .
    container_name: arzeno
    restart: unless-stopped
    ports:
      - "127.0.0.1:8765:8765"        # doar pentru reverse proxy; "8765:8765" pentru LAN direct
    environment:
      PUID: "1000"
      PGID: "1000"
      TZ: Europe/Bucharest
      ARZENO_PUBLIC_URL: https://arzeno.exemplu.ro
      ARZENO_TRUST_PROXY: "1"
      ARZENO_SECRET_KEY_FILE: /run/secrets/arzeno_key
      # ARZENO_ALLOW_INSECURE_HTTP: "1"   # doar LAN de încredere, fără HTTPS
    volumes:
      - /volume1/projects:/projects          # rădăcina proiectelor (ARZENO_PROJECTS_ROOT)
      - arzeno-data:/data                    # cont, sesiuni, setări, conversații, secrete
      - arzeno-agent-home:/agent-home        # profil browser, cache-uri, tmp agent
    secrets: [arzeno_key]
    shm_size: 1gb
    cap_drop: [ALL]
    cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL]
    security_opt: ["no-new-privileges:true"]
    pids_limit: 2048
    mem_limit: 4g
    extra_hosts:
      - "host.docker.internal:host-gateway"  # llama.cpp / Ollama / LM Studio pe gazdă: http://host.docker.internal:11434/v1

  code-server:                                # opțional: docker compose --profile vscode up -d
    image: codercom/code-server:4.96.4        # versiune fixată
    profiles: [vscode]
    restart: unless-stopped
    user: "1000:1000"
    env_file: ./code-server.env               # HASHED_PASSWORD=...
    volumes:
      - /volume1/projects:/home/coder/projects
    ports:
      - "127.0.0.1:8766:8080"

secrets:
  arzeno_key:
    file: ./secrets/arzeno_key                # openssl rand -base64 32 > secrets/arzeno_key

volumes:
  arzeno-data:
  arzeno-agent-home:
```

### 9.4 Reverse proxy cu HTTPS

Caddy (certificat automat):

```
arzeno.exemplu.ro {
  reverse_proxy 127.0.0.1:8765
}
code.exemplu.ro {
  reverse_proxy 127.0.0.1:8766
}
```

nginx: `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme;
proxy_read_timeout 3600s; client_max_body_size 100m;`. La reverse proxy-ul Synology/QNAP trebuie adăugate manual anteturile WebSocket.
Recomandat: acces din afara casei prin **Tailscale/WireGuard**, nu port deschis în router. HTTP simplu: cookie-urile `Secure` nu se salvează
pe `http://` (excepție `localhost`), deci fără HTTPS e nevoie de `ARZENO_ALLOW_INSECURE_HTTP=1` (cookie-uri fără prefix `__Host-`, avertisment în UI).

---

## 10. Teste

Noi (vitest, `tests/server/`):

| Fișier | Ce acoperă |
|---|---|
| `passwordHash.test.ts` | format, verificare, timp constant, rehash la parametri noi |
| `firstRun.test.ts` | doar hash-ul parolei unice pe disc; o parolă nouă la fiecare repornire până la setup; inutilizabilă după setup; `reset-password` |
| `tokens.test.ts` | `alg: none` / alt algoritm respins, expirare, `tv` vechi, `scope: setup` nefolosibil în altă parte |
| `authService.test.ts` | login, refresh cu rotație, reutilizare → familie revocată, logout, logout-all, schimbare parolă |
| `rateLimiter.test.ts` | per IP, per cont, `X-Forwarded-For` doar cu trust proxy |
| `httpAuthz.test.ts` | **fiecare rută** non-publică → 401; Origin greșit → 403 (HTTP și upgrade WS); anteturi de securitate; GET fără efecte |
| `rootJail.test.ts` | `../`, căi absolute, NUL, Unicode, symlink fișier/folder/rupt, proiect symlink spre exterior, nume de proiect invalide; TOCTOU prin `/proc/self/fd` (doar Linux) |
| `arzenoTools.test.ts` (extins) | în modul server, căile din afara rădăcinii sunt refuzate fără aprobare; alt proiect din rădăcină cere aprobare; temp-ul agentului permis; desktop neschimbat |
| `fileService.test.ts` | etag / 412, CRLF + BOM păstrate, clasificare binar/mare, anteturile pentru `raw` (fără `text/html` inline) |
| `webHost.test.ts` | dialoguri în coadă fără client, retrimise la conectare, primul răspuns câștigă, broadcast multi-tab |
| `serverStorage.test.ts` | AES-GCM dus-întors, fișier modificat → eșuează închis, permisiuni `0600` |
| `agentProcess.test.ts` | uid/gid/env filtrat (Linux, sărit pe Windows) |
| `browserStream.test.ts` | cu CDP fals: ack pe cadre, maparea coordonatelor, oprire fără abonați |
| `serverE2E.test.ts` | server pe port 0 cu directoare temporare: parolă unică → setup → login → WS → `user-message` cu provider fals → `agent-message` |

Plus: suita existentă trebuie să treacă neschimbată (garanția pentru VS Code/desktop) și un test de fum Docker în CI (build, run, `/healthz`,
banner-ul cu parola unică în `docker logs`, 401 pe `/api/projects`).

---

## 11. Plan pe faze

Estimările sunt în zile de lucru ale unui dezvoltator (cu asistența agentului), incluzând testele.

| Fază | Conținut | Efort |
|---|---|---|
| **0. Pregătire în codul comun** | `kind: 'web'`; opțiuni `jailRoot` / `allowOutsideGrants` / `agentTempRoot` în executor; hook `spawnOptions` în ShellRunner/MCP/rg/browser; `ARZENO_AGENT_TEMP`, `ARZENO_BROWSER_ARGS`; redactare în Logger. Fără schimbări de comportament pe desktop/VS Code. | 2–3 |
| **1. MVP server** | `node:http` + `ws`, router default-deny, anteturi; autentificare completă (§4); `ServerStorage`; `WebHost` + `ProjectHub` (proiecte din rădăcină, creare, git clone, ștergere în coș); bridge + `WebShell` minimal (login, prima pornire, lista proiectelor, chatul existent, dialoguri în pagină); `RootJail` + `JailedFs`; `spawnAsAgent`; Dockerfile, entrypoint, compose, documentație reverse proxy; teste §10 (fără editor/browser). | 9–11 |
| **2. Fișiere și editor** | Arbore leneș, watcher, CodeMirror 6 cu tab-uri, salvare cu etag, merge la conflict, imagini, upload/download, layout telefon; `openFile`/`showDiff`/`activeEditor` prin editorul web. | 5–7 |
| **3. Browser în UI** | `BrowserStream` + `BrowserView` (screencast, input, tab-uri, dialoguri JS), „alege element” și „deschide browserul” funcționale. | 4–6 |
| **4. Finisări** | `code-server` în compose (0,5); lista de dispozitive/sesiuni; Web Push pentru aprobări cu browserul închis; blocarea rețelelor private; build multi-arch în `publish.js`; opțional SSO pentru code-server (2–3) și proxy de previzualizare pe origin separat (2–3); TOTP 2FA (1–2). | 4–10 |

MVP utilizabil (faza 0 + 1): **≈ 11–14 zile**. Tot planul: **≈ 24–32 zile** (fără opționalele din faza 4: ≈ 22–27).
Ordinea propusă de livrare: 0 → 1 (comit separat per bloc: auth, jail, host, Docker) → 2 → 3 → 4.

---

### Stadiul implementării

- **Faza 0 — gata (2026-12-01).** `src/agent/AgentRuntime.ts` (`configureAgentRuntime`: `jailRoot`, `tempRoot`, `process`
  cu uid/gid/env); jail-ul în `ArzenoToolExecutor` (refuz fără întrebare în afara rădăcinii, grant-uri ignorate, symlink-uri
  verificate și în alte proiecte); `agentSpawnOptions` în ShellRunner, Ripgrep, BrowserSession, `agentCommand` (setpriv) +
  `agentEnv` în McpBridge; `ARZENO_AGENT_TEMP`, `ARZENO_BROWSER_ARGS`; `HostKind` cu `'web'`; redactare în Logger.
  Teste: `tests/agentRuntime.test.ts`. VS Code și desktop: neschimbate (suita existentă trece).
- **Faza 1 — MVP făcut (2026-12-01), pe branch-ul de lucru.** `src/server/`: `config`, `ServerStorage` (AES-256-GCM),
  `auth/` (scrypt, JWT HS256, refresh rotit cu detectarea reutilizării, rate limiting), `ArzenoServer` (router default-deny,
  Origin + `X-Arzeno`, anteturi, WebSocket autentificat), `ProjectHub` + `WebHost` (proiecte din rădăcină, creare / git clone /
  coș, dialoguri în pagină cu coadă, selector de foldere limitat la rădăcină), `main.ts` (banner cu parola unică, log rotit,
  utilizatorul `agent`), `cli.ts`. `src/web/`: prima pornire, autentificare, proiecte, dialoguri, bara de sus; chatul este
  `App` din `src/webview`, neschimbat. `Dockerfile`, `docker/`, `docker-compose.yml`, ghid în `docs/SELF_HOSTING.md`.
  Teste: `tests/server/auth.test.ts`, `tests/server/http.test.ts`.
  - **Abatere de la plan:** JWT-ul e implementat direct cu `node:crypto` (doar HS256, antet fix), fără `jose`: o dependență
    în minus și nicio negociere de algoritm.
  - **Rămas din faza 1:** `JailedFs` (verificarea prin `/proc/self/fd`, §5.2); fișierele restaurate prin „undo” din chat
    rămân ale serverului (nu primesc `chown`); Web Push pentru aprobări cu browserul închis (faza 4).

- **Faza 2 — făcută (2026-12-01).** Editor integrat: `FileService` (arbore, citire/salvare cu etag și 409 la conflict,
  operații, coș, descărcare sigură, upload; fiecare deschidere verificată prin `/proc/self/fd` pe Linux, deci și
  `JailedFs` pentru API-ul de fișiere), `FileWatcher` (chokidar), CodeMirror 6 încărcat la cerere, tab-uri, comparație
  side-by-side la conflict, vizualizări Chat / Fișiere / Ambele. Agentul primește fișierul activ și selecția din editor.
  În plus față de plan: **panoul Git** (status, diff față de ultimul commit, commit, pull fast-forward, push, autorul
  commit-urilor), comun cu git-ul agentului prin același utilizator, token și identitate.
- **Faza 3 — făcută (2026-12-02).** Pagina **Browser**: `BrowserStream` transmite tab-ul activ al browserului agentului
  prin CDP `Page.startScreencast` (cadre JPEG confirmate unul câte unul, sărite pentru un client lent), urmărește
  tab-ul pe care trece agentul și trimite înapoi mouse-ul, rotița, tastele, lipirea de text și navigarea utilizatorului.
  Butoanele „Deschide browserul” și „Alege element” din chat aduc pagina în vedere.
- **Rămas:** `JailedFs` și pentru uneltele agentului (scrierile din `ArzenoToolExecutor`); dialogurile JS și `<select>`-urile native din browserul live;
  imaginea Docker e ~1,5 GB, din care ~600 MB Chromium (de decis: variantă fără browser).

## 12. Riscuri

1. **Autentificarea e singura barieră în fața unui shell.** O eroare acolo = execuție de cod pe NAS. Atenuare: default deny + testul care
   enumeră rutele, Origin pe WS, rate limiting, HTTPS, recomandarea VPN, eventual TOTP.
2. **Prompt injection** → ieșire din jail, citirea secretelor, atacuri în LAN. Atenuare: cele trei straturi din §2; rețeaua rămâne punctul slab (§5.4).
3. **Cursa symlink (TOCTOU)** — atenuată prin `/proc/self/fd`, rest acoperit de uid-ul separat.
4. **Chromium `--no-sandbox`** — un exploit în renderer ajunge la uid-ul `agent` din container (nu la `/data`, nu la gazdă).
5. **Resurse pe NAS** — Chromium (~300–500 MB), build-urile agentului și un LLM local concurează pentru RAM/CPU → limite în compose.
6. **Agenții continuă cu browserul închis** — aprobări care așteaptă ore, costuri la providerii plătiți. Atenuare: indicator „X aprobări în
   așteptare”, Web Push (faza 4), opțional limită de timp configurabilă.
7. **inotify / volume de rețea** — watch nefuncțional pe NFS/SMB → polling.
8. **Trei gazde de întreținut** — `ChatController` presupune un singur UI; multi-tab trebuie testat (ex. două aprobări simultane).
9. **XSS** — orice HTML din proiect randat pe origin-ul Arzeno ar fi critic: markdown fără `rehype-raw`, `raw` ca attachment, CSP strict.
10. **Pierderi de date** — ștergere de proiect, suprascriere în editor → coș, etag, merge.
11. **Compatibilitate NAS** — doar `amd64` și `arm64` (Chromium Debian nu e practic pe `armv7`); NAS-uri vechi pe 32 de biți nu sunt suportate.
12. **Presiune de a folosi HTTP simplu în LAN** — flag explicit, avertisment permanent în UI.

---

## 13. Decizii (aprobate pe 2026-12-01: toate recomandările)

| # | Întrebare | Recomandare |
|---|---|---|
| D1 | Separarea privilegiilor: server root-în-container cu capabilități reduse + uid `agent` pentru procesele agentului, sau totul ca un singur uid (mai simplu, dar agentul poate citi cheile API și cheia JWT)? | Separare (≈ +1 zi). |
| D2 | Hash parolă: scrypt (Node, fără dependențe) sau argon2id (modul nativ)? | scrypt. |
| D3 | Fără HTTPS: doar flag explicit `ARZENO_ALLOW_INSECURE_HTTP`, sau și TLS integrat cu certificat autosemnat? | Reverse proxy + flag; fără TLS integrat în MVP. |
| D4 | Un singur utilizator sau mai mulți (fiecare cu rădăcina lui)? | Unul singur acum; formatul `auth.json` permite extinderea. |
| D5 | Editor: CodeMirror 6 sau Monaco? | CodeMirror 6. |
| D6 | VS Code: doar editor integrat + `code-server` separat (B), sau și SSO prin Arzeno (C)? | B; C doar dacă deranjează a doua parolă. |
| D7 | Browser: screencast (a) în faza 3, capturi (c) până atunci? Chromium cu `--no-sandbox` implicit? | Da și da (cu varianta seccomp documentată). |
| D8 | Conținutul imaginii: doar Node + git + rg + Chromium, sau și o variantă `-full` cu Python/compilatoare? Registry: `ghcr.io/dumitruiuga/arzeno-server`? | Slim + `-full` mai târziu; GHCR. |
| D9 | Expunere pe Internet: doar prin VPN, sau și direct cu HTTPS? Adăugăm TOTP 2FA? | VPN recomandat; TOTP în faza 4 dacă se expune direct. |
| D10 | Ștergerea unui proiect: coș cu retenție de 7 zile sau ștergere definitivă? | Coș. |
| D11 | Portul implicit: 8765? | 8765. |
| D12 | Agentul continuă când browserul e închis, iar aprobările așteaptă nelimitat? | Da; limită configurabilă, implicit fără. |
| D13 | Avem nevoie de previzualizarea serverelor de dezvoltare (port / subdomeniu separat)? | Da, în faza 4. |
| D14 | Blocarea rețelelor private pentru `web_fetch`/browser activă implicit? | Opțională, implicit oprită (llama.cpp e de obicei în LAN). |

---

## Anexă: variabile de mediu

| Variabilă | Implicit (container) | Rol |
|---|---|---|
| `ARZENO_PROJECTS_ROOT` | `/projects` | rădăcina jail-ului; un subfolder = un proiect |
| `ARZENO_DATA_DIR` | `/data` | cont, sesiuni, setări, secrete, loguri |
| `ARZENO_AGENT_HOME` / `ARZENO_AGENT_TEMP` | `/agent-home` / `/agent-home/tmp` | HOME și temp pentru procesele agentului |
| `ARZENO_PORT` / `ARZENO_HOST` | `8765` / `0.0.0.0` | ascultare |
| `ARZENO_PUBLIC_URL` | — | origin-ul permis (Origin, cookie-uri, link-ul din banner) |
| `ARZENO_TRUST_PROXY` | `0` | crede `X-Forwarded-For` / `X-Forwarded-Proto` |
| `ARZENO_ALLOW_INSECURE_HTTP` | `0` | permite login pe HTTP simplu |
| `ARZENO_SECRET_KEY_FILE` | — | cheia de criptare a secretelor (Docker secret) |
| `ARZENO_ACCESS_TOKEN_MINUTES` / `ARZENO_SESSION_DAYS` | `15` / `30` | durate token |
| `PUID` / `PGID` | `1000` / `1000` | uid/gid pentru `agent` și pentru fișierele create în proiecte |
| `ARZENO_BROWSER`, `ARZENO_BROWSER_HEADLESS`, `ARZENO_BROWSER_PROFILE`, `ARZENO_BROWSER_ARGS` | Chromium headless | browserul agentului |
| `ARZENO_WATCH_POLLING` | `0` | watch prin polling (NFS/SMB) |
| `ARZENO_MAX_UPLOAD_MB` | `100` | limita de upload |
| `ARZENO_BLOCK_PRIVATE_NETWORKS` / `ARZENO_ALLOWED_HOSTS` | `0` / — | filtru SSRF pentru `web_fetch` și browser |
