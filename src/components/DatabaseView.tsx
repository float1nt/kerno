import { DatabaseHost } from './database/DatabaseHost';

export function DatabaseView({
  dbId,
  paneId = 'primary',
}: {
  dbId: string;
  paneId?: 'primary' | 'secondary';
}) {
  return <DatabaseHost dbId={dbId} mode="page" paneId={paneId} />;
}
