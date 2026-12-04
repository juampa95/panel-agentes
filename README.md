# Panel de agentes

Panel local para no perderse con muchos agentes de Claude Code en paralelo. Agrupa las sesiones por
**feature** (aunque estén en repos distintos y con ramas de nombres distintos), muestra en qué estado
está cada una y deja hablar con cada agente desde el navegador, con su terminal real.

```
▼ checkout-v2          1 esperándote · 2 trabajando · 3 repos
   repo-A  feat/checkout     🟡 esperándote — Terminó, te toca
   repo-B  feat/pago-nuevo   🟢 trabajando — Edit · agregá el endpoint…
   repo-C  jp/checkout       🟢 trabajando
▼ facturacion-api      inactiva
```

## Qué hace

- **Features**: cada bloque agrupa los agentes que trabajan en lo mismo. Muestra el estado general y se
  despliega para ver cada agente.
- **Estados en vivo**: 🟢 *trabajando*, 🟡 *esperándote* (terminó o te pide permiso), ⚪ *cerrada*.
  Los informan hooks de Claude Code; las features con alguien esperándote suben arriba.
- **Terminal en el navegador**: tocás un agente y tenés su Claude Code completo (escribir, aprobar
  permisos, `/comandos`). `Ctrl+C` con texto seleccionado copia, `Ctrl+V` pega, `Shift+Enter` = salto de línea.
- **Lanzar agentes sin configurar nada**: elegís feature y repo, nada más. El panel le arma a cada agente una
  carpeta aislada (git worktree) con una rama que se llama igual que la feature en todos los repos, partiendo de
  tu HEAD local, y le copia los archivos ignorados por git (`.env`, credenciales). Si la feature ya tiene carpeta
  en ese repo y no hay un agente vivo ahí, continúa en la misma. Si el repo tiene cambios sin commitear, avisa y
  ofrece trabajar en la carpeta principal.
- **Resumen**: una tarjeta por agente con su objetivo, el último pedido, la última respuesta y cuánto cambió
  (archivos sin commitear y commits). Es la vista inicial; el nombre de cada feature abre su resumen.
- **Reanudar**: si cerrás un agente o reiniciás el panel, *Reanudar* lo retoma con todo su historial
  (`claude --resume`).
- **Avisos**: notificación del navegador cuando un agente pasa a esperarte.
- **Carpetas de repos configurables**: la primera vez te pide dónde están tus repos (podés elegir varias
  carpetas). Sirve para usarlo en otra máquina.

## Uso

Requiere Node 20+, git y Claude Code instalados.

```powershell
npm install
```

```powershell
npm start
```

Abre el navegador solo con un link que trae un token (`http://127.0.0.1:4317/?t=...`). El token queda en
una cookie y no hace falta volver a usarlo en ese navegador. Si cerrás la pestaña, entrá directo a
`http://127.0.0.1:4317`.

Para arrancarlo sin abrir el navegador: `npm run start:bg`.

## Cómo funciona

- `server.js`: servidor HTTP + WebSocket. Lanza cada agente con `node-pty` y transmite su terminal al
  navegador (xterm.js). Escucha solo en `127.0.0.1`, exige el token y valida Host/Origin: una terminal en
  el navegador da acceso a tu shell, así que no tiene que quedar expuesta.
- `hook.js`: hook de Claude Code que le avisa el estado al panel. **No toca `~/.claude/settings.json`**:
  se le pasa a cada agente con `--settings` y solo actúa en las sesiones lanzadas por el panel.
- Los datos (features, agentes, carpetas, token) viven en `~/.panel-agentes/` (o en `PANEL_AGENTES_HOME`).
- Los worktrees se crean en `<carpeta de repos>/.worktrees/<repo>/<rama>`. No se copian dependencias
  (`node_modules`, `.venv`) ni cachés. Quitar un agente del panel **no** borra su rama ni su worktree.

### Variables opcionales

| Variable | Para qué |
|---|---|
| `PANEL_PORT` | Puerto (default 4317, o `port` en `~/.panel-agentes/config.json`) |
| `PANEL_AGENTES_HOME` | Carpeta de datos (default `~/.panel-agentes`) |

Si `claude` no se encuentra solo, poné la ruta en `claudePath` dentro de `~/.panel-agentes/config.json`.

## Limitaciones conocidas

- Solo se puede interactuar con los agentes que lanzó el panel. Una sesión abierta en otra terminal no se
  puede "tomar" en vivo: cerrala ahí y reanudala desde el panel.
- Si se cierra el panel, se cierran los agentes que corren adentro (quedan para *Reanudar*).
- Si nunca usaste Claude Code en un repo, la primera vez pregunta si confiás en la carpeta: contestalo en la
  terminal del panel. Los worktrees de un repo ya confiado no vuelven a preguntar.

## Dependencias

Versiones exactas, a propósito: `node-pty 1.1.0`, `ws 8.23.1`, `@xterm/xterm 6.0.0`, `@xterm/addon-fit 0.11.0`.
Subir una versión es un cambio propio: actualizarla, probar y recién ahí commitear.
