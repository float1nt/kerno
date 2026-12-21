import { DatabaseHost } from './database/DatabaseHost';

export function DatabaseView({ dbId }: { dbId: string }) {
  return <DatabaseHost dbId={dbId} mode="page" />;
}
