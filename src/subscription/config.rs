use super::*;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PoolSlot {
    Account {
        #[serde(rename = "recordId")]
        record_id: String,
    },
    Group {
        id: String,
        name: String,
        #[serde(default)]
        members: Vec<String>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FallbackTarget {
    Leave,
    Auto,
    Group {
        #[serde(rename = "groupId")]
        group_id: String,
    },
    Priority,
    Position {
        index: usize,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubscriptionConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub auto_activate: bool,
    #[serde(default)]
    pub account_order: Vec<String>,
    /// Ordered overrides within the explicitly enabled account set.
    #[serde(default)]
    pub account_priority: Vec<String>,
    /// Optional ordered schedule combining standalone sequential accounts and
    /// automatic-allocation groups (weekly-score ranked within each group).
    #[serde(default)]
    pub pool_slots: Vec<PoolSlot>,
    /// Optional exit conditions for priority-pool accounts; completing one
    /// removes the account from `account_priority` only (returns to auto pool).
    #[serde(default)]
    pub account_priority_exit: HashMap<String, AccountTemporary>,
    #[serde(default)]
    pub force_priority: bool,
    #[serde(default, deserialize_with = "subscription_models")]
    pub models: Vec<crate::providers::SaveModel>,
    /// Missing model keys retain legacy access. An explicit empty list denies all seats.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_accounts: HashMap<String, Vec<String>>,
    #[serde(default)]
    pub proxy_url: String,
    #[serde(default)]
    pub account_reserves: HashMap<String, AccountReserve>,
    /// Temporary / conditional transition rules; completing one moves the
    /// account to `fallback` (defaulting to removing from the entire pool).
    #[serde(default)]
    pub account_temporary: HashMap<String, AccountTemporary>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountReserve {
    #[serde(default)]
    pub short_term_percent: Option<u8>,
    #[serde(default)]
    pub long_term_percent: Option<u8>,
}

impl AccountReserve {
    pub fn enabled(&self) -> bool {
        self.short_term_percent.is_some() || self.long_term_percent.is_some()
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TemporaryResetTarget {
    Short,
    Long,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporaryTimeRange {
    pub start_minutes: u16,
    pub end_minutes: u16,
}

impl TemporaryResetTarget {
    pub fn label(self) -> &'static str {
        match self {
            Self::Short => "5h 额度",
            Self::Long => "周额度",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountTemporary {
    #[serde(default)]
    pub short_remaining_percent: Option<u8>,
    #[serde(default)]
    pub weekly_remaining_percent: Option<u8>,
    #[serde(default)]
    pub short_term_percent: Option<u8>,
    #[serde(default)]
    pub long_term_percent: Option<u8>,
    #[serde(default)]
    pub duration_minutes: Option<u32>,
    #[serde(default)]
    pub until_reset: Option<TemporaryResetTarget>,
    /// Daily allowed time windows in UTC+8. Being outside every window is an
    /// exit condition. A range may cross midnight.
    #[serde(default)]
    pub time_ranges: Vec<TemporaryTimeRange>,
    /// Keep this rule after it exits and add the account back when conditions
    /// become eligible again.
    #[serde(default)]
    pub auto_join: bool,
    #[serde(default)]
    pub fallback: Option<FallbackTarget>,
}

impl AccountTemporary {
    pub fn enabled(&self) -> bool {
        self.short_remaining_percent.is_some()
            || self.weekly_remaining_percent.is_some()
            || self.short_term_percent.is_some()
            || self.long_term_percent.is_some()
            || self.duration_minutes.is_some()
            || self.until_reset.is_some()
            || !self.time_ranges.is_empty()
    }

    pub fn can_return(&self) -> bool {
        matches!(
            self.fallback,
            Some(FallbackTarget::Group { .. } | FallbackTarget::Position { .. })
        ) || self.auto_join
    }

    pub fn needs_usage(&self) -> bool {
        self.short_remaining_percent.is_some()
            || self.weekly_remaining_percent.is_some()
            || self.short_term_percent.is_some()
            || self.long_term_percent.is_some()
            || self.until_reset.is_some()
    }
}

// Both stored settings and editor drafts pass through this boundary. External
// API discovery has its own provider-supplied names and must stay independent.
fn subscription_models<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<crate::providers::SaveModel>, D::Error> {
    let mut models = Vec::deserialize(deserializer)?;
    apply_model_defaults(&mut models);
    Ok(models)
}

pub(super) fn apply_model_defaults(models: &mut [crate::providers::SaveModel]) {
    for model in models {
        let name = model.display_name.trim();
        if (name.is_empty() || name == model.model_id)
            && let Some(default) = crate::providers::default_gpt_label(&model.model_id)
        {
            model.display_name = default;
        }
    }
}

impl SubscriptionConfig {
    pub fn effective_slots(&self) -> Vec<PoolSlot> {
        if !self.pool_slots.is_empty() {
            return self.pool_slots.clone();
        }
        let mut slots = Vec::new();
        for id in &self.account_priority {
            if self.account_order.contains(id) {
                slots.push(PoolSlot::Account {
                    record_id: id.clone(),
                });
            }
        }
        let auto_members: Vec<String> = self
            .account_order
            .iter()
            .filter(|id| !self.account_priority.contains(id))
            .cloned()
            .collect();
        if !auto_members.is_empty() {
            slots.push(PoolSlot::Group {
                id: "auto".into(),
                name: "自动分配组".into(),
                members: auto_members,
            });
        }
        slots
    }

    pub fn sync_from_slots(&mut self) {
        if self.pool_slots.is_empty() {
            return;
        }
        let mut order = Vec::new();
        let mut priority = Vec::new();
        let mut seen = HashSet::new();
        for slot in &mut self.pool_slots {
            match slot {
                PoolSlot::Account { record_id } => {
                    if seen.insert(record_id.clone()) {
                        order.push(record_id.clone());
                        priority.push(record_id.clone());
                    }
                }
                PoolSlot::Group { name, members, .. } => {
                    *name = name.trim().to_string();
                    members.retain(|id| seen.insert(id.clone()));
                    order.extend(members.iter().cloned());
                }
            }
        }
        self.account_order = order;
        self.account_priority = priority;
    }

    pub fn remove_from_slots(&mut self, id: &str) {
        if !self.pool_slots.is_empty() {
            self.pool_slots
                .retain(|slot| !matches!(slot, PoolSlot::Account { record_id } if record_id == id));
            for slot in &mut self.pool_slots {
                if let PoolSlot::Group { members, .. } = slot {
                    members.retain(|m| m != id);
                }
            }
        }
        // sync_from_slots preserves legacy lists for an empty table.
        if self.pool_slots.is_empty() {
            self.account_order.retain(|item| item != id);
            self.account_priority.retain(|item| item != id);
        } else {
            self.sync_from_slots();
        }
    }

    /// Executes a conditional transition to `fallback`.
    /// Returns `(left_pool, destination_label)`.
    pub fn move_account_to_fallback(
        &mut self,
        id: &str,
        fallback: &FallbackTarget,
    ) -> (bool, String) {
        self.account_temporary.remove(id);
        self.account_priority_exit.remove(id);
        match fallback {
            FallbackTarget::Leave => {
                self.remove_from_slots(id);
                (true, "已自动移出额度池".into())
            }
            FallbackTarget::Auto => {
                if !self.pool_slots.is_empty() {
                    self.remove_from_slots(id);
                    let target_idx = self
                        .pool_slots
                        .iter()
                        .position(|s| matches!(s, PoolSlot::Group { id: gid, .. } if gid == "auto"))
                        .or_else(|| {
                            self.pool_slots
                                .iter()
                                .rposition(|s| matches!(s, PoolSlot::Group { .. }))
                        });
                    let group_name = if let Some(idx) = target_idx {
                        if let PoolSlot::Group { name, members, .. } = &mut self.pool_slots[idx] {
                            members.push(id.to_string());
                            name.clone()
                        } else {
                            "自动分配组".into()
                        }
                    } else {
                        self.pool_slots.push(PoolSlot::Group {
                            id: "auto".into(),
                            name: "自动分配组".into(),
                            members: vec![id.to_string()],
                        });
                        "自动分配组".into()
                    };
                    self.sync_from_slots();
                    (false, format!("已转入「{group_name}」"))
                } else {
                    self.account_priority.retain(|item| item != id);
                    if !self.account_order.iter().any(|item| item == id) {
                        self.account_order.push(id.to_string());
                    }
                    (false, "已转入自动分配池".into())
                }
            }
            FallbackTarget::Group { group_id } => {
                if self.pool_slots.is_empty() {
                    let effective = self.effective_slots();
                    if effective
                        .iter()
                        .any(|s| matches!(s, PoolSlot::Group { id: gid, .. } if gid == group_id))
                    {
                        self.pool_slots = effective;
                    }
                }
                let has_group = self
                    .pool_slots
                    .iter()
                    .any(|s| matches!(s, PoolSlot::Group { id: gid, .. } if gid == group_id));
                if !has_group {
                    self.remove_from_slots(id);
                    return (true, "目标小组不存在，已自动移出额度池".into());
                }
                self.remove_from_slots(id);
                let mut group_name = String::new();
                for slot in &mut self.pool_slots {
                    if let PoolSlot::Group {
                        id: gid,
                        name,
                        members,
                    } = slot
                        && gid == group_id
                    {
                        members.push(id.to_string());
                        group_name = name.clone();
                        break;
                    }
                }
                self.sync_from_slots();
                (false, format!("已转入小组「{group_name}」"))
            }
            FallbackTarget::Position { index } => {
                self.pool_slots = self.effective_slots();
                self.remove_from_slots(id);
                let at = (*index).min(self.pool_slots.len());
                self.pool_slots.insert(
                    at,
                    PoolSlot::Account {
                        record_id: id.to_owned(),
                    },
                );
                self.sync_from_slots();
                (false, format!("已回到第 {} 位", at + 1))
            }
            FallbackTarget::Priority => {
                if !self.pool_slots.is_empty() {
                    self.remove_from_slots(id);
                    let insert_at = self
                        .pool_slots
                        .iter()
                        .take_while(|s| matches!(s, PoolSlot::Account { .. }))
                        .count();
                    self.pool_slots.insert(
                        insert_at,
                        PoolSlot::Account {
                            record_id: id.to_string(),
                        },
                    );
                    self.sync_from_slots();
                    (false, "已转入优先顺序位".into())
                } else {
                    if !self.account_order.iter().any(|item| item == id) {
                        self.account_order.push(id.to_string());
                    }
                    if !self.account_priority.iter().any(|item| item == id) {
                        self.account_priority.push(id.to_string());
                    }
                    (false, "已转入优先池".into())
                }
            }
        }
    }

    fn seat_enabled(&self, id: &str, model: &crate::providers::SaveModel) -> bool {
        model.visible
            && self
                .model_accounts
                .get(&model.model_id)
                .is_none_or(|ids| ids.iter().any(|seat| seat == id))
    }

    pub(super) fn has_assigned_model(&self, id: &str) -> bool {
        self.models.iter().any(|m| self.seat_enabled(id, m))
    }

    pub(crate) fn allows_model(&self, id: &str, model: &str) -> bool {
        // The internal reviewer is not a selectable conversation model.
        if model == AUTO_REVIEW_MODEL {
            return self.has_assigned_model(id);
        }
        self.models
            .iter()
            .any(|m| m.model_id == model && self.seat_enabled(id, m))
    }

    pub(super) fn routes_to(&self, id: &str, model: &str) -> bool {
        self.enabled
            && self.account_order.iter().any(|seat| seat == id)
            && self.allows_model(id, model)
    }

    pub fn load(paths: &AccountPaths) -> anyhow::Result<Self> {
        let mut config: Self =
            crate::store::load(&paths.state_dir.join("subscription.json"), "账户池配置")?;
        // Migrate legacy 0.3.23-0.3.30 priority-exit rules (identified by
        // `weeklyRemainingPercent` on a priority-pool account) into
        // `account_priority_exit` without turning ordinary temporary-join
        // accounts into priority accounts.
        let legacy_priority_exit: Vec<String> = config
            .account_temporary
            .iter()
            .filter(|(id, temp)| {
                config.account_priority.contains(*id)
                    && !config.account_priority_exit.contains_key(*id)
                    && temp.fallback.is_none()
                    && temp.weekly_remaining_percent.is_some()
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in legacy_priority_exit {
            if let Some(rule) = config.account_temporary.remove(&id) {
                config.account_priority_exit.insert(id, rule);
            }
        }
        Ok(config)
    }

    pub(crate) fn write_unchecked(&self, paths: &AccountPaths) -> anyhow::Result<()> {
        atomic_write(
            &paths.state_dir.join("subscription.json"),
            &serde_json::to_vec_pretty(self)?,
        )?;
        Ok(())
    }

    pub fn save(&self, paths: &AccountPaths) -> anyhow::Result<()> {
        if self.account_order.len() > 100
            || self.models.len() > 100
            || self.model_accounts.len() > 100
            || self.account_reserves.len() > 100
            || self.account_temporary.len() > 100
            || self.account_priority.len() > 100
            || self.account_priority_exit.len() > 100
            || self.pool_slots.len() > 100
        {
            bail!("账户池最多支持 100 个账户、模型或调度槽位");
        }
        let accounts = AccountVault::new(paths.clone()).list_accounts()?;
        if !self.pool_slots.is_empty() {
            let mut slot_accounts = HashSet::new();
            let mut group_ids = HashSet::new();
            for slot in &self.pool_slots {
                match slot {
                    PoolSlot::Account { record_id } => {
                        if !accounts.iter().any(|a| a.record_id == *record_id)
                            || !slot_accounts.insert(record_id)
                        {
                            bail!("调度顺序表包含重复或不存在的账户，请刷新列表");
                        }
                    }
                    PoolSlot::Group { id, name, members } => {
                        let trimmed = name.trim();
                        if id.is_empty() || id.len() > 64 || !group_ids.insert(id) {
                            bail!("自动小组 ID 无效或重复");
                        }
                        if trimmed.is_empty() || trimmed.chars().count() > 40 {
                            bail!("自动小组名称须为 1 至 40 个字符");
                        }
                        for member in members {
                            if !accounts.iter().any(|a| a.record_id == *member)
                                || !slot_accounts.insert(member)
                            {
                                bail!("自动小组包含重复或不存在的账户，请刷新列表");
                            }
                        }
                    }
                }
            }
            if group_ids.len() > 50 {
                bail!("最多支持 50 个自动小组");
            }
        }
        let mut priorities = HashSet::new();
        for id in &self.account_priority {
            if !self.account_order.contains(id) || !priorities.insert(id) {
                bail!("优先池必须由已参与的账户组成，且不能重复");
            }
        }
        for (id, exit) in &self.account_priority_exit {
            if !self.account_priority.contains(id)
                || [exit.short_term_percent, exit.long_term_percent]
                    .into_iter()
                    .flatten()
                    .any(|value| value == 0 || value > 100)
            {
                bail!("优先退出条件必须属于优先池账户，百分比须为 1 至 100 的整数");
            }
            if exit.duration_minutes.is_some_and(|m| m == 0 || m > 43_200) {
                bail!("优先退出时间须为 1 至 43200 分钟的整数");
            }
            if exit.short_remaining_percent.is_some_and(|p| p > 100)
                || exit.weekly_remaining_percent.is_some_and(|p| p > 100)
            {
                bail!("剩余额度退出阈值须为 0 至 100 的整数");
            }
            if exit.time_ranges.len() > 24
                || exit.time_ranges.iter().any(|range| {
                    range.start_minutes >= 24 * 60
                        || range.end_minutes >= 24 * 60
                        || range.start_minutes == range.end_minutes
                })
            {
                bail!("优先退出时间段须为 00:00 至 23:59，且起止时间不能相同，最多 24 段");
            }
            if !exit.enabled() {
                bail!("优先退出条件须至少设置一项有效条件");
            }
        }
        for (id, reserve) in &self.account_reserves {
            if !accounts.iter().any(|a| a.record_id == *id)
                || [reserve.short_term_percent, reserve.long_term_percent]
                    .into_iter()
                    .flatten()
                    .any(|value| value > 100)
            {
                bail!("保留额度必须属于已有账户，百分比须为 0 至 100 的整数");
            }
        }
        let effective_groups: HashSet<String> = self
            .effective_slots()
            .into_iter()
            .filter_map(|slot| match slot {
                PoolSlot::Group { id, .. } => Some(id),
                _ => None,
            })
            .collect();
        for (id, temp) in &self.account_temporary {
            if !accounts.iter().any(|a| a.record_id == *id)
                || [temp.short_term_percent, temp.long_term_percent]
                    .into_iter()
                    .flatten()
                    .any(|value| value == 0 || value > 100)
            {
                bail!("临时使用额度必须属于已有账户，百分比须为 1 至 100 的整数");
            }
            if temp.duration_minutes.is_some_and(|m| m == 0 || m > 43_200) {
                bail!("临时使用时间须为 1 至 43200 分钟的整数");
            }
            if temp.short_remaining_percent.is_some_and(|p| p > 100)
                || temp.weekly_remaining_percent.is_some_and(|p| p > 100)
            {
                bail!("剩余额度退出阈值须为 0 至 100 的整数");
            }
            if temp.time_ranges.len() > 24
                || temp.time_ranges.iter().any(|range| {
                    range.start_minutes >= 24 * 60
                        || range.end_minutes >= 24 * 60
                        || range.start_minutes == range.end_minutes
                })
            {
                bail!("临时时间段须为 00:00 至 23:59，且起止时间不能相同，最多 24 段");
            }
            if let Some(FallbackTarget::Group { group_id }) = &temp.fallback
                && !effective_groups.contains(group_id)
            {
                bail!("条件流转指定的目标小组不存在");
            }
            if matches!(
                temp.fallback,
                Some(FallbackTarget::Position { index: 100.. })
            ) {
                bail!("临时归位顺序超出范围");
            }
            if !temp.enabled() {
                bail!("临时加入的账户请至少设置一项 5h 或周使用额度，或设置临时使用时间");
            }
        }
        let mut seen = HashSet::new();
        for id in &self.account_order {
            if !seen.insert(id) || !accounts.iter().any(|a| a.record_id == *id) {
                bail!("账户池包含重复或不存在的账户，请刷新列表");
            }
        }
        let mut seen = HashSet::new();
        for model in &self.models {
            if model.model_id.is_empty()
                || model.model_id.len() > 200
                || model.display_name.len() > 160
                || !model
                    .model_id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
                || !seen.insert(&model.model_id)
            {
                bail!("账户池模型 ID 无效或重复");
            }
        }
        for (model, ids) in &self.model_accounts {
            let mut seats = HashSet::new();
            if !seen.contains(model)
                || ids.len() > 100
                || ids
                    .iter()
                    .any(|id| !seats.insert(id) || !accounts.iter().any(|a| a.record_id == *id))
            {
                bail!("模型分配包含未知模型、重复或不存在的账户，请刷新列表");
            }
        }
        if self.enabled
            && ((self.account_order.is_empty() && self.account_temporary.is_empty())
                || (!self.models.iter().any(|m| m.visible) && self.model_accounts.is_empty()))
        {
            bail!("启用账户池前请选择至少一个账户并读取模型");
        }
        crate::net::validate_proxy(&self.proxy_url)?;
        self.write_unchecked(paths)?;
        Ok(())
    }

    pub(crate) fn client(&self) -> anyhow::Result<reqwest::Client> {
        crate::net::official_client(&self.proxy_url)
    }

    pub fn catalog(&self) -> Vec<CatalogModel> {
        if !self.enabled {
            return Vec::new();
        }
        self.models
            .iter()
            .filter(|m| {
                m.visible
                    && self
                        .model_accounts
                        .get(&m.model_id)
                        .is_none_or(|ids| ids.iter().any(|id| self.account_order.contains(id)))
            })
            .map(|model| CatalogModel {
                route_id: route_id(&model.model_id),
                model_id: model.model_id.clone(),
                display_name: if model.display_name.is_empty() {
                    model.model_id.clone()
                } else {
                    model.display_name.clone()
                },
                provider_id: crate::integrations::SUBSCRIPTION_ID.into(),
                provider_name: "ChatGPT 订阅".into(),
                native_provider_id: crate::config::POOL_PROVIDER_ID.into(),
                context_window: None,
                tool_mode: None,
                protocol: Some(crate::providers::ProviderProtocol::Responses),
            })
            .collect()
    }
}
