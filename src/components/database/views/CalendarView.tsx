import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import type { HydratedRow } from '../../../../shared/types';
import { useI18n } from '../../../i18n';
import { useWorkspaceStore } from '../../../store/workspaceStore';

const DAY_MS = 86400_000;

/** 严格按 UTC 零点计算月历 42 天网格边界，消除东八区等本地时区错一天问题 */
export function buildUtcMonthGrid(year: number, monthIndex: number): {
  days: Array<{ utcMs: number; dayNum: number; inMonth: boolean; dateKey: string }>;
  gridStartMs: number;
  gridEndMs: number;
} {
  const firstOfMonth = Date.UTC(year, monthIndex, 1);
  const firstDow = new Date(firstOfMonth).getUTCDay(); // 0 = Sun
  const gridStartMs = firstOfMonth - firstDow * DAY_MS;

  const days = [];
  for (let i = 0; i < 42; i++) {
    const utcMs = gridStartMs + i * DAY_MS;
    const d = new Date(utcMs);
    days.push({
      utcMs,
      dayNum: d.getUTCDate(),
      inMonth: d.getUTCMonth() === monthIndex,
      dateKey: d.toISOString().slice(0, 10),
    });
  }

  return {
    days,
    gridStartMs,
    gridEndMs: gridStartMs + 42 * DAY_MS - 1,
  };
}

interface CalendarViewProps {
  year: number;
  monthIndex: number;
  datePropId: string;
  rows: HydratedRow[];
  onChangeMonth: (year: number, monthIndex: number) => void;
  onAddEventOnDate: (utcMs: number) => Promise<void>;
}

export function CalendarView({
  year,
  monthIndex,
  datePropId,
  rows,
  onChangeMonth,
  onAddEventOnDate,
}: CalendarViewProps) {
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const { t } = useI18n();
  const { days } = buildUtcMonthGrid(year, monthIndex);
  const todayKey = new Date().toISOString().slice(0, 10);

  const prevMonth = () => {
    if (monthIndex === 0) onChangeMonth(year - 1, 11);
    else onChangeMonth(year, monthIndex - 1);
  };
  const nextMonth = () => {
    if (monthIndex === 11) onChangeMonth(year + 1, 0);
    else onChangeMonth(year, monthIndex + 1);
  };
  const goToday = () => {
    const now = new Date();
    onChangeMonth(now.getUTCFullYear(), now.getUTCMonth());
  };

  return (
    <div className="calendar-root">
      <div className="calendar-nav">
        <strong className="calendar-month-label">{t.calendarMonthLabel(year, monthIndex)}</strong>
        <div className="calendar-nav-btns">
          <button type="button" className="subtle-btn" onClick={prevMonth} title={t.calendarPrevMonth}>
            <ChevronLeft size={14} />
          </button>
          <button type="button" className="subtle-btn" onClick={goToday}>
            {t.calendarToday}
          </button>
          <button type="button" className="subtle-btn" onClick={nextMonth} title={t.calendarNextMonth}>
            <ChevronRight size={14} />
          </button>
        </div>
      </div>

      <div className="calendar-grid">
        {t.calendarWeekdays.map((w) => (
          <div key={w} className="calendar-weekday">
            {w}
          </div>
        ))}

        {days.map((day) => {
          const dayEndMs = day.utcMs + DAY_MS - 1;
          const dayRows = rows.filter((r) => {
            const c = r.properties[datePropId];
            if (!c || c.num === null) return false;
            const start = c.num;
            const end = c.date_end ?? c.num;
            return start <= dayEndMs && end >= day.utcMs;
          });

          return (
            <div
              key={day.dateKey}
              className={`calendar-cell ${day.inMonth ? '' : 'out-month'} ${day.dateKey === todayKey ? 'today' : ''}`}
            >
              <div className="calendar-cell-head">
                <span className="calendar-day-num">{day.dayNum}</span>
                <button
                  type="button"
                  className="calendar-add-btn"
                  title={t.calendarAddOnDate(day.dateKey)}
                  onClick={() => void onAddEventOnDate(day.utcMs)}
                >
                  <Plus size={12} />
                </button>
              </div>

              <div className="calendar-events">
                {dayRows.map((r) => {
                  const title = String(
                    (r.block.content as { title?: string }).title || r.block.plain_text || t.untitled,
                  );
                  return (
                    <button
                      key={r.block.id}
                      type="button"
                      className="calendar-event-pill"
                      onClick={() => void selectItem(r.block.id, 'page')}
                    >
                      {title}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
