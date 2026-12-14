import {
  Controller,
  Get,
  Inject,
  Logger,
  Module,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Broker } from "./broker.ts";
import { loadConfig, type Config } from "./config.ts";
import { CoreClient } from "./core.ts";
import { TenantDatabases } from "./db.ts";
import { handle } from "./handler.ts";

@Controller()
export class HealthController {
  private readonly broker: Broker;

  constructor(@Inject(Broker) broker: Broker) {
    this.broker = broker;
  }

  @Get("health")
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  ready() {
    if (!this.broker.connected)
      throw new ServiceUnavailableException("The broker is not connected.");
    return { status: "ok" };
  }
}

/** Starts and stops what the events flow through, with the application. */
function broker(config: Config) {
  const logger = new Logger("Events");
  const databases = new TenantDatabases(config.database);
  const core = new CoreClient(config.coreApiUrl, config.signingKey);
  const broker = new Broker({
    url: config.rabbitmqUrl,
    retryMs: config.retryMs,
    handle: (event, deliver) => handle(event, { core, databases, deliver }),
    log: (message) => logger.warn(message),
    // Docker starts it again, which connects afresh.
    onLost: () => {
      logger.error("Lost the broker.");
      process.exit(1);
    },
  });

  return Object.assign(broker, {
    onApplicationBootstrap: () => broker.start(),
    onApplicationShutdown: async () => {
      await broker.stop();
      await databases.close();
    },
  });
}

@Module({
  controllers: [HealthController],
  providers: [{ provide: Broker, useFactory: () => broker(loadConfig()) }],
})
export class AppModule {}
