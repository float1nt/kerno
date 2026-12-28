use anyhow::Result;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use crate::models::{AgentRunChanges, AgentRunRecord, AgentThreadDetail, AgentThreadSummary};

pub fn list_agent_threads(conn: &Connection) -> Result<Vec<AgentThreadSummary>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.title, t.provider, t.model, t.effort, t.session_id,
                t.target_id, t.target_type, t.target_title, t.created_at, t.updated_at,
                (SELECT COUNT(*) FROM agent_runs r WHERE r.thread_id = t.id) AS run_count,
                COALESCE(
                    (SELECT CASE WHEN LENGTH(TRIM(r.text)) > 0 THEN r.text ELSE r.prompt END
                     FROM agent_runs r
                     WHERE r.thread_id = t.id
                     ORDER BY r.created_at DESC
                     LIMIT 1),
                    ''
                ) AS last_preview
         FROM agent_threads t
         ORDER BY t.updated_at DESC
         LIMIT 100",
    )?;

    let rows = stmt.query_map([], |r| {
        let preview_raw: String = r.get(12)?;
        let preview = preview_raw
            .replace('\n', " ")
            .chars()
            .take(120)
            .collect::<String>();
        Ok(AgentThreadSummary {
            id: r.get(0)?,
            title: r.get(1)?,
            provider: r.get(2)?,
            model: r.get(3)?,
            effort: r.get(4)?,
            session_id: r.get(5)?,
            target_id: r.get(6)?,
            target_type: r.get(7)?,
            target_title: r.get(8)?,
            created_at: r.get(9)?,
            updated_at: r.get(10)?,
            run_count: r.get::<_, i64>(11)?.max(0) as usize,
            last_preview: preview,
        })
    })?;

    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

pub fn load_agent_thread(
    conn: &Connection,
    thread_id: &str,
) -> Result<Option<AgentThreadDetail>> {
    let thread_opt: Option<AgentThreadSummary> = conn
        .query_row(
            "SELECT id, title, provider, model, effort, session_id,
                    target_id, target_type, target_title, created_at, updated_at
             FROM agent_threads
             WHERE id = ?1",
            params![thread_id],
            |r| {
                Ok(AgentThreadSummary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    provider: r.get(2)?,
                    model: r.get(3)?,
                    effort: r.get(4)?,
                    session_id: r.get(5)?,
                    target_id: r.get(6)?,
                    target_type: r.get(7)?,
                    target_title: r.get(8)?,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                    run_count: 0,
                    last_preview: String::new(),
                })
            },
        )
        .optional()?;

    let Some(mut thread) = thread_opt else {
        return Ok(None);
    };

    let mut stmt = conn.prepare(
        "SELECT id, provider, provider_label, model_label, mode, prompt,
                target_id, target_type, target_title, selected_text, status, text,
                tools_json, errors_json, stderr_json, changes_json,
                undone, inserted, exit_code, created_at, updated_at
         FROM agent_runs
         WHERE thread_id = ?1
         ORDER BY created_at ASC",
    )?;

    let run_rows = stmt.query_map(params![thread_id], |r| {
        let tools_str: String = r.get(12)?;
        let errors_str: String = r.get(13)?;
        let stderr_str: String = r.get(14)?;
        let changes_str: Option<String> = r.get(15)?;
        Ok(AgentRunRecord {
            id: r.get(0)?,
            provider: r.get(1)?,
            provider_label: r.get(2)?,
            model_label: r.get(3)?,
            mode: r.get(4)?,
            prompt: r.get(5)?,
            target_id: r.get(6)?,
            target_type: r.get(7)?,
            target_title: r.get(8)?,
            selected_text: r.get(9)?,
            status: r.get(10)?,
            text: r.get(11)?,
            tools: serde_json::from_str(&tools_str).unwrap_or_default(),
            errors: serde_json::from_str(&errors_str).unwrap_or_default(),
            stderr_lines: serde_json::from_str(&stderr_str).unwrap_or_default(),
            changes: changes_str
                .as_deref()
                .and_then(|s| serde_json::from_str::<AgentRunChanges>(s).ok()),
            undone: r.get::<_, i64>(16)? != 0,
            inserted: r.get::<_, i64>(17)? != 0,
            exit_code: r.get(18)?,
            created_at: r.get(19)?,
            updated_at: r.get(20)?,
        })
    })?;

    let mut runs = Vec::new();
    for item in run_rows {
        runs.push(item?);
    }
    thread.run_count = runs.len();
    if let Some(last) = runs.last() {
        let raw = if last.text.trim().is_empty() {
            &last.prompt
        } else {
            &last.text
        };
        thread.last_preview = raw.replace('\n', " ").chars().take(120).collect();
    }

    Ok(Some(AgentThreadDetail { thread, runs }))
}

pub fn save_agent_thread_snapshot(
    conn: &mut Connection,
    thread: &AgentThreadSummary,
    runs: &[AgentRunRecord],
) -> Result<()> {
    let now = Utc::now().timestamp_millis();
    let created_at = if thread.created_at > 0 {
        thread.created_at
    } else {
        now
    };
    let updated_at = if thread.updated_at > 0 {
        thread.updated_at
    } else {
        now
    };

    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO agent_threads(
            id, title, provider, model, effort, session_id,
            target_id, target_type, target_title, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            provider = excluded.provider,
            model = excluded.model,
            effort = excluded.effort,
            session_id = excluded.session_id,
            target_id = excluded.target_id,
            target_type = excluded.target_type,
            target_title = excluded.target_title,
            updated_at = excluded.updated_at",
        params![
            thread.id,
            thread.title,
            thread.provider,
            thread.model,
            thread.effort,
            thread.session_id,
            thread.target_id,
            thread.target_type,
            thread.target_title,
            created_at,
            updated_at,
        ],
    )?;

    for (idx, run) in runs.iter().enumerate() {
        let r_created = if run.created_at > 0 {
            run.created_at
        } else {
            created_at + idx as i64
        };
        let r_updated = if run.updated_at > 0 {
            run.updated_at
        } else {
            now
        };
        let tools_json = serde_json::to_string(&run.tools).unwrap_or_else(|_| "[]".into());
        let errors_json = serde_json::to_string(&run.errors).unwrap_or_else(|_| "[]".into());
        let stderr_json = serde_json::to_string(&run.stderr_lines).unwrap_or_else(|_| "[]".into());
        let changes_json = run
            .changes
            .as_ref()
            .and_then(|c| serde_json::to_string(c).ok());

        tx.execute(
            "INSERT INTO agent_runs(
                id, thread_id, provider, provider_label, model_label, mode, prompt,
                target_id, target_type, target_title, selected_text, status, text,
                tools_json, errors_json, stderr_json, changes_json,
                undone, inserted, exit_code, created_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17,
                ?18, ?19, ?20, ?21, ?22
             )
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                text = excluded.text,
                tools_json = excluded.tools_json,
                errors_json = excluded.errors_json,
                stderr_json = excluded.stderr_json,
                changes_json = excluded.changes_json,
                undone = excluded.undone,
                inserted = excluded.inserted,
                exit_code = excluded.exit_code,
                updated_at = excluded.updated_at",
            params![
                run.id,
                thread.id,
                run.provider,
                run.provider_label,
                run.model_label,
                run.mode,
                run.prompt,
                run.target_id,
                run.target_type,
                run.target_title,
                run.selected_text,
                run.status,
                run.text,
                tools_json,
                errors_json,
                stderr_json,
                changes_json,
                if run.undone { 1_i64 } else { 0_i64 },
                if run.inserted { 1_i64 } else { 0_i64 },
                run.exit_code,
                r_created,
                r_updated,
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_agent_thread(conn: &Connection, thread_id: &str) -> Result<()> {
    conn.execute("DELETE FROM agent_threads WHERE id = ?1", params![thread_id])?;
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn persists_lists_loads_and_deletes_agent_threads() {
        let tmp = std::env::temp_dir().join(format!("kerno-thread-test-{}", Uuid::now_v7()));
        let state = crate::db::open_app_state(&tmp, false).unwrap();

        let thread = AgentThreadSummary {
            id: "thr-1".into(),
            title: "润色架构文档".into(),
            provider: "agy".into(),
            model: "gemini-3-pro".into(),
            effort: "high".into(),
            session_id: Some("sess-xyz".into()),
            target_id: Some("page-1".into()),
            target_type: "page".into(),
            target_title: "用户识别架构".into(),
            created_at: 1000,
            updated_at: 2000,
            run_count: 1,
            last_preview: String::new(),
        };
        let run = AgentRunRecord {
            id: "run-1".into(),
            provider: "agy".into(),
            provider_label: "Antigravity".into(),
            model_label: "Gemini 3 Pro · 高".into(),
            mode: "edit".into(),
            prompt: "帮我优化这一节".into(),
            target_id: Some("page-1".into()),
            target_type: "page".into(),
            target_title: "用户识别架构".into(),
            selected_text: None,
            status: "done".into(),
            text: "已完成润色并写入。".into(),
            tools: vec!["kerno page append".into()],
            errors: vec![],
            stderr_lines: vec![],
            changes: None,
            undone: false,
            inserted: false,
            exit_code: Some(0),
            created_at: 1000,
            updated_at: 2000,
        };

        {
            let mut conn = state.write_conn.lock().unwrap();
            save_agent_thread_snapshot(&mut conn, &thread, &[run]).unwrap();
        }

        let listed = {
            let conn = state.read_conn.lock().unwrap();
            list_agent_threads(&conn).unwrap()
        };
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "thr-1");
        assert_eq!(listed[0].run_count, 1);
        assert!(listed[0].last_preview.contains("已完成润色"));

        let loaded = {
            let conn = state.read_conn.lock().unwrap();
            load_agent_thread(&conn, "thr-1").unwrap().unwrap()
        };
        assert_eq!(loaded.thread.session_id.as_deref(), Some("sess-xyz"));
        assert_eq!(loaded.runs.len(), 1);
        assert_eq!(loaded.runs[0].tools, vec!["kerno page append"]);

        {
            let conn = state.write_conn.lock().unwrap();
            delete_agent_thread(&conn, "thr-1").unwrap();
        }
        let after = {
            let conn = state.read_conn.lock().unwrap();
            list_agent_threads(&conn).unwrap()
        };
        assert!(after.is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
