import { createApp } from './app.js';
import { startWarmup } from './warmup.js';
const port = Number(process.env.PORT ?? 3000);
const server = createApp().listen(port, () => console.log(`API listening on ${port}`));
// Kick off cache self-warm once the server is accepting connections. Fire-and-
// forget: it never blocks or affects request serving.
startWarmup(server);
