# Panel de agentes

Un panel local para no perderse cuando tenés muchos agentes de [Claude Code](https://code.claude.com)
trabajando en paralelo, en uno o en varios repos.

Agrupa los agentes por **trabajo**, te muestra en qué está cada uno y te deja hablar con todos desde una
sola pestaña del navegador, con la terminal real de cada agente.

```
▼ checkout-v2          1 esperándote · 2 trabajando · 3 repos
   api        🟡 Esperándote
   web        🟢 Trabajando…
   infra      🟢 Trabajando…
▼ facturacion          inactiva
```

## Para qué sirve

Si trabajás con varias sesiones de Claude Code a la vez, el problema deja de ser el código y pasa a ser
acordarse de qué hace cada terminal. Este panel resuelve eso:

- **Un trabajo agrupa agentes de distintos repos.** Es un nombre para ordenarte (un fix, un proceso, algo
  nuevo), no una rama: cada agente crea la rama que corresponda cuando sabe qué va a hacer.
- **Resumen de un vistazo.** Una tarjeta por agente con su objetivo, lo último que le pediste, lo último
  que respondió y cuánto cambió (archivos sin commitear y commits).
- **Estados en vivo.** 🟢 *trabajando*, 🟡 *esperándote* (terminó o te pide permiso), ⚪ *cerrada*. Las
  trabajos con alguien esperándote suben arriba y, si querés, te avisa con una notificación del navegador.
- **La terminal de cada agente, en el navegador.** Es Claude Code completo: escribís, aprobás permisos,
  usás `/comandos`.
- **Lanzar agentes sin configurar nada.** Elegís trabajo y repo. El panel le arma a cada agente una
  carpeta aislada (un git worktree) para que no se pisen entre ellos.
- **Los agentes de un trabajo se conocen.** Cada uno sabe quiénes son sus compañeros, en qué repo están
  y cuál es su objetivo, y coordina solo con ellos.
- **Reanudar.** Cerrás todo, volvés al otro día y cada agente sigue con su conversación.

## Requisitos

- [Node.js](https://nodejs.org) 20 o superior
- [git](https://git-scm.com)
- [Claude Code](https://code.claude.com/docs) instalado y con sesión iniciada (probá que `claude` abra en una terminal)

Está desarrollado y probado en **Windows 11**. En macOS y Linux debería funcionar (el código contempla
ambos), pero no está probado.

## Instalación

```powershell
git clone https://github.com/juampa95/panel-agentes.git
```

```powershell
cd panel-agentes
```

```powershell
npm install
```

## Cómo se usa

### Abrirlo

```powershell
npm start
```

Se abre el navegador solo, con un link que trae un token (`http://127.0.0.1:4317/?t=...`). El token queda
guardado en ese navegador; después alcanza con entrar a `http://127.0.0.1:4317`.

**En Windows, sin ventana de terminal:** hacé doble clic en `abrir-panel.vbs`. Levanta el panel en segundo
plano y abre el navegador; si ya estaba corriendo, solo abre la pestaña. Para tenerlo a mano, creá un
acceso directo a ese archivo en el escritorio. Se apaga con el botón **⏻ Apagar** del panel.

### Primera vez

El panel te pregunta **dónde tenés tus repos**. Navegás tus carpetas desde la página y elegís una o más
(por ejemplo `Documents\GitHub`). Queda guardado en esa máquina y lo cambiás cuando quieras con
**📁 Carpetas**.

### El día a día

1. **+ Trabajo** y le ponés un nombre, por ejemplo `control de horas: formato de fecha`.
2. **+ agente** en ese trabajo: elegís el repo y, si querés, escribís qué tiene que hacer. Eso queda como
   objetivo del agente.
3. Repetís el paso 2 por cada repo que toque el trabajo.
4. En el **Resumen** ves todas las tarjetas. Tocás una para abrir su terminal; **← Resumen** te devuelve.
5. Al terminar, menú **⋯ → Cerrar trabajo** limpia las carpetas de los agentes.

**⇲ Traer sesión** suma al panel una sesión de Claude que abriste en otra terminal. Lista las sesiones
abiertas en la máquina, con su carpeta, su estado y su primer pedido. La que elegís se cierra allá
(también la ventana, si querés) y sigue acá con toda su conversación, en la misma carpeta. No crea
worktree ni rama. Si la sesión está trabajando, te pide confirmación, porque traerla corta lo que estaba
haciendo.

En la terminal: `Ctrl+C` con texto seleccionado copia, `Ctrl+V` pega y `Shift+Enter` hace un salto de línea.
`Ctrl +`, `Ctrl -` y `Ctrl 0` (o `Ctrl` + ruedita, o los botones **A−** / **A+**) cambian el tamaño de la letra
de las terminales sin hacer zoom en el navegador. Si después ves renglones encimados, `Ctrl+L` redibuja.

### Qué resuelve el panel cuando lanzás un agente

- Crea una **carpeta aparte** (git worktree) en `<carpeta de repos>/.worktrees/<repo>/<trabajo>`.
- **No crea ninguna rama.** La carpeta arranca en el último commit de la rama en la que estás parado, con
  tus commits locales, sin rama (HEAD separado). Al agente se le indica que cree la rama que corresponda
  (`fix/...`, `feat/...`) antes de su primer commit, o que se cambie a una existente si el pedido es seguirla.
- **Copia los archivos que git ignora** (`.env`, credenciales, configuración local). No copia dependencias
  ni cachés (`node_modules`, `.venv`, `dist`…).
- Si el trabajo **ya tiene carpeta** en ese repo y no hay un agente abierto ahí, continúa en la misma, en la
  rama que le haya puesto el agente. Si hay uno abierto, crea otra carpeta (`<trabajo>-2`).
- Si el repo tiene **cambios sin commitear**, te avisa: la carpeta nueva arranca del último commit y no los
  vería. Con un clic podés elegir trabajar en la carpeta principal.
- Si elegís una carpeta que **ya es un worktree**, el agente trabaja ahí mismo.

### Cerrar un trabajo

**Cerrar trabajo** te muestra, carpeta por carpeta, qué va a pasar antes de hacerlo:

- Borra la carpeta de trabajo **solo si no tiene nada pendiente**: ni archivos sin commitear ni commits
  propios sin subir.
- Si tiene algo pendiente, la conserva y el trabajo sigue abierto con esos agentes. Los commits hechos sin
  rama también cuentan como pendientes.
- No toca la carpeta principal del repo ni worktrees que no haya creado el panel.
- La rama del agente se borra únicamente si ya está mergeada (`git branch -d`).

**Solo quitar del panel** saca el trabajo de la lista sin tocar nada en disco.

> Los archivos **ignorados por git** que un agente haya generado dentro de su carpeta (salidas de datos,
> un `.venv` propio) se borran junto con la carpeta. Lo que protege a una carpeta son los cambios que git ve.

## Cómo funciona

- `server.js`: servidor HTTP y WebSocket. Lanza cada agente con [`node-pty`](https://github.com/microsoft/node-pty)
  y transmite su terminal al navegador con [xterm.js](https://xtermjs.org).
- `hook.js`: un hook de Claude Code que le avisa al panel el estado de cada sesión y le entrega al agente
  la lista de sus compañeros de trabajo. **No modifica tu configuración de Claude Code**: se le pasa a
  cada agente con `--settings` y solo actúa en las sesiones que lanzó el panel.
- `lib/repos.js`: repos, ramas, worktrees y limpieza. `lib/store.js`: configuración y estado.
- `public/`: la página (HTML, CSS y JavaScript sin framework).

Los datos del panel (trabajos, agentes, carpetas elegidas, token y `panel.log`) viven en `~/.panel-agentes/`,
fuera del repo.

La comunicación entre agentes usa la mensajería entre sesiones locales que trae Claude Code. El panel solo
aporta los nombres únicos de sesión y la lista de quién es compañero de quién.

### Configuración opcional

| Variable | Para qué |
|---|---|
| `PANEL_PORT` | Puerto. Por defecto 4317, o `port` en `~/.panel-agentes/config.json` |
| `PANEL_AGENTES_HOME` | Carpeta de datos. Por defecto `~/.panel-agentes` |
| `PANEL_NO_OPEN` | Con cualquier valor, no abre el navegador al arrancar (igual que `npm run start:bg`) |

Si `claude` no se encuentra solo, poné la ruta al ejecutable en `claudePath`, dentro de
`~/.panel-agentes/config.json`.

## Seguridad

Una terminal en el navegador equivale a acceso a tu máquina, así que:

- El servidor **solo escucha en `127.0.0.1`**. No es accesible desde la red.
- Todo pedido necesita el **token**, que se genera al primer arranque y se guarda en
  `~/.panel-agentes/config.json` con permisos solo para tu usuario.
- Se validan los encabezados `Host` y `Origin`, para que otra página abierta en tu navegador no pueda
  hablarle al panel.

No lo expongas con un túnel ni cambies la dirección de escucha: no está pensado para usarse en red.

## Limitaciones conocidas

- Solo se puede interactuar con los agentes que lanzó el panel. Una sesión abierta en otra terminal no se
  puede tomar en vivo: cerrala ahí y, dentro de un agente del panel, usá `/resume` para traerla.
- Si se apaga el panel, se cierran los agentes que corren adentro. Quedan para **Reanudar**.
- Las carpetas nuevas no traen dependencias instaladas. A cada agente se le indica que reuse el entorno
  del repo principal antes de instalar uno.
- Si nunca usaste Claude Code en un repo, la primera vez pregunta si confiás en la carpeta: se contesta
  en la terminal del panel. Las carpetas de trabajo de un repo ya confiado no vuelven a preguntar.

## Dependencias

Van con versión exacta, a propósito: `node-pty 1.1.0`, `ws 8.23.1`, `@xterm/xterm 6.0.0` y
`@xterm/addon-fit 0.11.0`. Subir una versión es un cambio propio: actualizarla, probar y recién ahí commitear.

## Licencia

[MIT](LICENSE).
