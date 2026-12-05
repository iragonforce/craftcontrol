/** Read-only owner view of coordinated recovery sets. */
export function createBackupScreen({ content, api, t, formatDate, toast }) {
  return async function renderBackups() {
    const section = document.createElement("section");
    section.className = "server-panel block-panel";
    const title = document.createElement("h2");
    title.textContent = t("backupTitle");
    const help = document.createElement("p");
    help.textContent = t("backupHelp");
    const list = document.createElement("div");
    section.append(title, help, list);
    content.replaceChildren(section);

    let backups;
    try {
      ({ backups } = await api("/api/backups"));
    } catch (error) {
      list.textContent = t("backupUnavailable");
      toast(error.message, true);
      return;
    }
    if (!Array.isArray(backups) || backups.length === 0) {
      list.textContent = t("backupEmpty");
      return;
    }
    for (const backup of backups) {
      const row = document.createElement("div");
      row.className = "server-nav-item";
      const description = document.createElement("span");
      description.textContent = `${backup.id} · ${backup.world || t("unknown")} · ${backup.created_at ? formatDate(backup.created_at) : t("unknown")}`;
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      const verify = document.createElement("button");
      verify.type = "button";
      verify.dataset.backupId = backup.id;
      verify.textContent = t("backupVerify");
      verify.addEventListener("click", async () => {
        verify.disabled = true;
        status.textContent = t("checking");
        try {
          const result = await api(`/api/backups/${encodeURIComponent(backup.id)}/verify`);
          status.textContent = result.ok ? t("backupVerified") : t("backupFailed");
        } catch (error) {
          status.textContent = t("backupFailed");
          toast(error.message, true);
        } finally {
          verify.disabled = false;
        }
      });
      row.append(description, verify, status);
      list.append(row);
    }
  };
}
