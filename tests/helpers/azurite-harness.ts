import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

export const AZURITE_IMAGE = 'mcr.microsoft.com/azure-storage/azurite:3.33.0';
export const AZURITE_BLOB_PORT = 10000;

// Public well-known Azurite development storage credentials (never used outside local/CI test containers).
const AZURITE_ACCOUNT_NAME = 'devstoreaccount1';
const AZURITE_ACCOUNT_KEY =
  'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';

export interface AzuriteHarness {
  readonly container: StartedTestContainer;
  readonly host: string;
  readonly port: number;
  readonly blobEndpoint: string;
  readonly connectionString: string;
  stop(): Promise<void>;
}

export async function startAzuriteHarness(): Promise<AzuriteHarness> {
  const container = await new GenericContainer(AZURITE_IMAGE)
    .withCommand([
      'azurite-blob',
      '--blobHost',
      '0.0.0.0',
      '--blobPort',
      String(AZURITE_BLOB_PORT),
      '--loose',
      '--skipApiVersionCheck',
    ])
    .withExposedPorts(AZURITE_BLOB_PORT)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(60_000)
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(AZURITE_BLOB_PORT);
  const blobEndpoint = `http://${host}:${port}/${AZURITE_ACCOUNT_NAME}`;
  const connectionString = [
    'DefaultEndpointsProtocol=http',
    `AccountName=${AZURITE_ACCOUNT_NAME}`,
    `AccountKey=${AZURITE_ACCOUNT_KEY}`,
    `BlobEndpoint=${blobEndpoint}`,
  ].join(';');

  return {
    container,
    host,
    port,
    blobEndpoint,
    connectionString,
    async stop() {
      await container.stop();
    },
  };
}
