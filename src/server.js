const http = require('http');
const config = require('./config');
const app = require('./app');
const { connectDB } = require('./config/database');
const { initSocket } = require('./config/socket');
const logger = require('./utils/logger.util');
const { assertSecrets } = require('./config/secretsCheck');

const start = async () => {
  // In production a missing, default, placeholder, short or duplicated secret stops the server; elsewhere it is a warning.
  try {
    const { problems, warnings } = assertSecrets(config);
    warnings.forEach((w) => logger.warn(w));
    problems.forEach((p) => logger.warn(`Configuration: ${p}`));
  } catch (err) {
    logger.error(err.message);
    process.exit(1);
  }

  await connectDB();

  const server = http.createServer(app);
  initSocket(server);

  server.listen(config.app.port, () => {
    logger.info(`Server running on port ${config.app.port} (${config.app.env})`);
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
};

start();
