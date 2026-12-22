import { useCallback, useEffect, useState } from 'react';
import {
  Calendar,
  CheckSquare,
  Hash,
  Link2,
  List,
  Tag,
  Tags,
  Type,
} from 'lucide-react';
import type {
  HydratedRow,
  PropertyDef,
  PropertyValueInput,
  PropType,
} from '../../../shared/types';
import { apiClient } from '../../api/client';
import { ICON_SIZE } from '../../styles/tokens';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { PropertyCell } from './PropertyCell';

function PropTypeIcon({ type }: { type: PropType }) {
  switch (type) {
    case 'number':
      return <Hash size={ICON_SIZE.xs} />;
    case 'select':
      return <Tag size={ICON_SIZE.xs} />;
    case 'multi_select':
      return <Tags size={ICON_SIZE.xs} />;
    case 'date':
      return <Calendar size={ICON_SIZE.xs} />;
    case 'checkbox':
      return <CheckSquare size={ICON_SIZE.xs} />;
    case 'url':
      return <Link2 size={ICON_SIZE.xs} />;
    case 'relation':
      return <List size={ICON_SIZE.xs} />;
    default:
      return <Type size={ICON_SIZE.xs} />;
  }
}

interface RowPropertiesPanelProps {
  dbId: string;
  rowId: string;
}

export function RowPropertiesPanel({ dbId, rowId }: RowPropertiesPanelProps) {
  const bumpDbVersion = useWorkspaceStore((s) => s.bumpDbVersion);
  const dbVersion = useWorkspaceStore((s) => s.dbVersionMap[dbId] ?? 0);
  const [propertyDefs, setPropertyDefs] = useState<PropertyDef[]>([]);
  const [row, setRow] = useState<HydratedRow | null>(null);

  const loadRowProps = useCallback(async () => {
    try {
      const res = await apiClient.queryDatabaseView({
        db_id: dbId,
        filter: null,
        sorts: [],
        limit: 500,
        offset: 0,
      });
      setPropertyDefs(res.property_defs);
      const found = res.rows.find((r) => r.block.id === rowId) ?? null;
      setRow(found);
    } catch (err) {
      console.error('[RowPropertiesPanel] Failed to load row properties:', err);
    }
  }, [dbId, rowId]);

  useEffect(() => {
    void loadRowProps();
  }, [loadRowProps, dbVersion]);

  if (!row || propertyDefs.length === 0) return null;

  const handleCommit = async (propId: string, val: PropertyValueInput) => {
    await apiClient.applyOps(
      [
        {
          op: 'set_property_value',
          block_id: rowId,
          db_id: dbId,
          prop_id: propId,
          value: val,
        },
      ],
      true,
    );
    bumpDbVersion(dbId);
  };

  const handleCommitRelations = async (
    propId: string,
    targets: Array<{ target_id: string; rank: string }>,
  ) => {
    await apiClient.applyOps(
      [
        {
          op: 'set_relation_links',
          source_id: rowId,
          prop_id: propId,
          targets,
        },
      ],
      true,
    );
    bumpDbVersion(dbId);
  };

  return (
    <section className="row-props-panel">
      {propertyDefs.map((prop) => (
        <div key={prop.id} className="row-prop-line">
          <div className="row-prop-label">
            <PropTypeIcon type={prop.prop_type} />
            <span>{prop.name}</span>
          </div>
          <div className="row-prop-value">
            <PropertyCell
              prop={prop}
              row={row}
              onCommit={(val) => void handleCommit(prop.id, val)}
              onCommitRelations={(targets) => void handleCommitRelations(prop.id, targets)}
            />
          </div>
        </div>
      ))}
    </section>
  );
}
