import 'dotenv/config';
import app from './app.js';

const port = Number(process.env.PORT ?? 5000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be a valid TCP port.');
}

const server = app.listen(port, () => {
  console.log(`AromaGlowV Backend running on port ${port}`);
});

server.on('error', error => {
  console.error('Backend server failed to start:', error.message);
  process.exitCode = 1;
});
