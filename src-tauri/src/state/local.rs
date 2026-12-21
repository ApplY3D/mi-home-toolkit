//! Prefer verified local miIO. Only Auto can fall back to a cloud read.
use super::*;
use crate::lan::{Access, Local};
use miio::miot::{ActionResult, Change, Invocation, LightChange, WriteResult};

#[derive(Deserialize, Clone, Copy, PartialEq)]
pub enum RawRoute {
    Cloud,
    AutoLan,
    LanOnly,
}

#[derive(Serialize)]
pub struct Report {
    #[serde(flatten)]
    pub readings: Readings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<Local>,
}

#[derive(Serialize)]
pub struct Written {
    #[serde(flatten)]
    pub result: WriteResult,
    /// The whole next view of a local change, with fresh tickets.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<Report>,
}

impl From<WriteResult> for Written {
    fn from(result: WriteResult) -> Self {
        Self { result, view: None }
    }
}

impl Report {
    fn active(readings: Readings) -> Self {
        Self {
            readings,
            local: Some(Local::Active),
        }
    }
}

impl<T: HttpTransport + Clone + 'static> AppState<T> {
    fn access(&self, id: u64, target: &ReadTarget) -> Result<Option<Access>> {
        let state = self.inner.lock().unwrap();
        let Session { client, info } = state.session(id)?;
        Ok(client
            .local_device(&info.country, target)
            .map(|b| self.lan.access(b)))
    }

    /// Read the device itself when possible, otherwise the cloud at once. With
    /// LAN only the cloud part answers without any request.
    pub async fn report(&self, id: u64, target: &ReadTarget, refresh_spec: bool) -> Result<Report> {
        self.reads
            .run(
                id,
                &target.did,
                self.status_report(id, target, refresh_spec),
            )
            .await
            .unwrap_or(Ok(Report {
                readings: Readings::Busy,
                local: None,
            }))
    }

    async fn status_report(
        &self,
        id: u64,
        target: &ReadTarget,
        refresh_spec: bool,
    ) -> Result<Report> {
        let cloud = |readings| Report {
            readings,
            local: None,
        };
        let Some(_guard) = self.lan.exclusive(&target.did) else {
            return Ok(cloud(Readings::Busy));
        };
        let Some(access) = self.access(id, target)? else {
            let readings = self.get_readings(id, target, refresh_spec).await?;
            return Ok(cloud(readings));
        };
        let current = || matches!(self.access(id, target), Ok(Some(now)) if now == access);
        let local = if target.legacy_light() {
            self.lan.read(&access, refresh_spec, current).await
        } else {
            self.lan.revoke(&target.did);
            match self
                .catalog
                .check_local_plan(&self.transport, target, refresh_spec, self.lan.only())
                .await
            {
                Ok(plan) => {
                    self.lan
                        .read_properties(
                            &access,
                            target,
                            &self.catalog,
                            &plan,
                            refresh_spec,
                            current,
                        )
                        .await
                }
                Err(reason) => Err(Local::Skipped(reason)),
            }
        };
        if self.access(id, target)?.as_ref() != Some(&access) {
            return Ok(cloud(Readings::Stale));
        }
        let failure = match local {
            Ok(readings) => {
                let state = self.inner.lock().unwrap();
                state.session(id)?.client.retire_cloud_view(target);
                return Ok(Report::active(readings));
            }
            Err(failure) => failure,
        };
        // A generic local attempt already performed the requested catalog refresh.
        let readings = match self
            .get_readings(id, target, refresh_spec && target.legacy_light())
            .await
        {
            // Keep the local outcome even when the cloud fallback fails.
            Err(CommandError::RequestFailed) if current() => Readings::ReadFailed,
            other => other?,
        };
        if matches!(readings, Readings::Stale | Readings::Renewed) {
            return Ok(cloud(readings));
        }
        Ok(Report {
            readings,
            local: Some(failure),
        })
    }

    pub async fn omitted(
        &self,
        id: u64,
        listed: &miio::RawTarget,
        page: usize,
    ) -> Option<Vec<miio::miot::ReadingService>> {
        self.reads
            .run(id, &listed.target.did, self.omitted_page(id, listed, page))
            .await
            .flatten()
    }

    async fn omitted_page(
        &self,
        id: u64,
        listed: &miio::RawTarget,
        page: usize,
    ) -> Option<Vec<miio::miot::ReadingService>> {
        let target = &listed.target;
        let _guard = self.lan.exclusive(&target.did)?;
        let access = || {
            let state = self.inner.lock().unwrap();
            let Session { client, info } = state.session(id).ok()?;
            if info.revision != listed.revision || !self.lan.only() {
                return None;
            }
            client
                .listed_local_device(&info.country, listed, false)
                .map(|d| self.lan.access(d))
        };
        let device = access()?;
        let current = || access().as_ref() == Some(&device);
        self.lan
            .read_omitted(&device, target, &self.catalog, page, current)
            .await
    }

    /// A local ticket never reaches the cloud, and a cloud ticket never
    /// reaches the bulb. `Unsent` lets the card read again and choose anew.
    pub async fn change_light(&self, id: u64, change: &LightChange) -> Result<Written> {
        let LightChange {
            target,
            field,
            ticket,
            value,
        } = change;
        let Some(_guard) = self.lan.exclusive(&target.did) else {
            return Ok(WriteResult::Busy.into());
        };
        if !Hub::issued(ticket) {
            return self.set_light(id, change).await.map(Written::from);
        }
        let Some(access) = self.access(id, target)? else {
            return Ok(WriteResult::Stale.into());
        };
        let current = || matches!(self.access(id, target), Ok(Some(now)) if now == access);
        let (result, readings) = self
            .lan
            .write(&access, *field, ticket, value, current)
            .await;
        self.inner.lock().unwrap().session(id)?;
        Ok(Written {
            result,
            view: readings.map(Report::active),
        })
    }

    pub async fn change_property(&self, id: u64, change: &Change) -> Result<Written> {
        let target = &change.target;
        let Some(_guard) = self.lan.exclusive(&target.did) else {
            return Ok(WriteResult::Busy.into());
        };
        if !Hub::issued(&change.ticket) {
            return self.set_property(id, change).await.map(Written::from);
        }
        let Some(access) = self.access(id, target)? else {
            return Ok(WriteResult::Stale.into());
        };
        let current = || matches!(self.access(id, target), Ok(Some(now)) if now == access);
        let (result, readings) = self
            .lan
            .write_property(&access, &self.catalog, change, current)
            .await;
        self.inner.lock().unwrap().session(id)?;
        Ok(Written {
            result,
            view: readings.map(Report::active),
        })
    }

    pub async fn run_action(&self, id: u64, invocation: &Invocation) -> Result<ActionResult> {
        let Some(_guard) = self.lan.exclusive(&invocation.target.did) else {
            return Ok(ActionResult::Busy);
        };
        self.invoke_action(id, invocation).await
    }

    pub async fn stop_command(&self, id: u64, command_id: &str) {
        self.waits.stop(id, command_id).await;
    }

    pub async fn raw_command(
        &self,
        id: u64,
        raw: &miio::RawTarget,
        route: RawRoute,
        command_id: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<Value> {
        if method.trim().is_empty() || command_id.is_empty() {
            return Err(CommandError::InvalidParams);
        }
        self.waits
            .run(id, command_id, async {
                let target = &raw.target;
                self.reads.stop(id, &target.did).await;
                if route == RawRoute::Cloud {
                    return self.run_command(id, raw, method, params).await;
                }
                let _guard = self
                    .lan
                    .exclusive(&target.did)
                    .ok_or(CommandError::RawBusy)?;
                let params = params
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| CommandError::InvalidParams)?
                    .unwrap_or(Value::Null);
                if method.len() > 2048 || params.to_string().len() > 2048 {
                    return Err(CommandError::RawTooLarge);
                }
                let session = self.inner.lock().unwrap().session(id)?.clone();
                let access = || {
                    let state = self.inner.lock().unwrap();
                    let s = state.session(id).ok()?;
                    if !Arc::ptr_eq(&session.client, &s.client)
                        || s.info.revision != raw.revision
                        || self.lan.only() != (route == RawRoute::LanOnly)
                    {
                        return None;
                    }
                    s.client
                        .listed_local_device(&s.info.country, raw, true)
                        .map(|d| self.lan.access(d))
                };
                let device = access().ok_or(CommandError::RawUnsent)?;
                let current = || access().as_ref() == Some(&device);
                let _operation = session
                    .client
                    .local_command(&session.info.country, raw)
                    .map_err(|_| CommandError::RawBusy)?;
                self.lan.revoke(&target.did);
                self.lan
                    .raw(&device, target, &self.catalog, method, &params, current)
                    .await
                    .map_err(|error| match error {
                        WriteResult::Invalid => CommandError::RawTooLarge,
                        WriteResult::Unsent | WriteResult::Stale => CommandError::RawUnsent,
                        WriteResult::Rejected => CommandError::RawRejected,
                        _ => CommandError::RequestFailed,
                    })
            })
            .await
            .unwrap_or(Err(CommandError::Cancelled))
    }

    pub async fn run_command(
        &self,
        id: u64,
        raw: &miio::RawTarget,
        method: &str,
        params: Option<&str>,
    ) -> Result<Value> {
        let did = &raw.target.did;
        let Some(_guard) = self.lan.exclusive(did) else {
            return Err(CommandError::RawBusy);
        };
        self.call_device(id, raw, method, params).await
    }
}
