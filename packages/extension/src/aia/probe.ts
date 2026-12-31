import { errorText } from '../pinganHealth/types';
import { AIA_PROBE_ALARM, AIA_PROBE_ENABLED_KEY, AIA_PROBE_MINUTES, AIA_PROBE_STATUS_KEY,
  aiaListBody, type AiaProbeStatus } from './collection';
import { saveAiaEvent } from './localStore';
import { AiaSessionError, findAiaPageSession, refreshAiaSession, type aiaSource, type AiaSession } from './source';

const stateKey = 'aiaLoginProbeSession';
type ProbeRun = { session: AiaSession } | { stopped: true };

export function createAiaProbe(source: ReturnType<typeof aiaSource>, getCollectionSession: () => Promise<AiaSession | undefined>) {
  async function isEnabled() {
    return (await chrome.storage.local.get(AIA_PROBE_ENABLED_KEY))[AIA_PROBE_ENABLED_KEY] === true;
  }

  async function getRun(): Promise<ProbeRun | undefined> {
    return (await chrome.storage.session.get(stateKey))[stateKey];
  }

  async function saveStatus(status: AiaProbeStatus) {
    await chrome.storage.local.set({ [AIA_PROBE_STATUS_KEY]: status });
    if (status.at) {
      await saveAiaEvent({ ...status, at: status.at, source: 'probe' }).catch(() => {
        console.warn('[友邦] 本地登录探测记录保存失败');
      });
    }
  }

  async function stop(error: unknown) {
    await chrome.alarms.clear(AIA_PROBE_ALARM);
    await chrome.storage.session.set({ [stateKey]: { stopped: true } satisfies ProbeRun });
    await saveStatus({ state: error instanceof AiaSessionError ? 'expired' : 'error',
      at: new Date().toISOString(), error: errorText(error) });
  }

  async function check(session: AiaSession) {
    try {
      await source(session, { list: aiaListBody('01', 1), probe: 'session' });
      if (!(await isEnabled())) return;
      if (!(await chrome.alarms.get(AIA_PROBE_ALARM))) {
        await chrome.alarms.create(AIA_PROBE_ALARM, { periodInMinutes: AIA_PROBE_MINUTES });
      }
      const nextAt = (await chrome.alarms.get(AIA_PROBE_ALARM))?.scheduledTime;
      await chrome.storage.session.set({ [stateKey]: { session } satisfies ProbeRun });
      await saveStatus({ state: 'success', at: new Date().toISOString(), since: session.observedAt, nextAt });
    } catch (error) {
      if (await isEnabled()) await stop(error);
    }
  }

  async function identify(observed?: AiaSession) {
    if (!(await isEnabled())) {
      await chrome.alarms.clear(AIA_PROBE_ALARM);
      return;
    }
    const run = await getRun();
    if (run && 'stopped' in run) return;
    if (run && 'session' in run) {
      const previous = run.session;
      const session = refreshAiaSession(previous, observed);
      if (session !== previous) await chrome.storage.session.set({ [stateKey]: { session } satisfies ProbeRun });
      // A page query may update the active credentials without moving the next alarm.
      if (!(await chrome.alarms.get(AIA_PROBE_ALARM))) await check(session);
      return;
    }
    await chrome.alarms.clear(AIA_PROBE_ALARM);
    const session = observed ?? await findAiaPageSession() ?? await getCollectionSession();
    if (!session) {
      await saveStatus({ state: 'waiting' });
      return;
    }
    await saveStatus({ state: 'checking' });
    await check(session);
  }

  async function advance(operation: () => Promise<void>) {
    await navigator.locks.request(stateKey, async () => {
      try { await operation(); }
      catch (error) { if (await isEnabled()) await stop(error); }
    });
  }

  return {
    identify: (session?: AiaSession) => advance(() => identify(session)),
    settingsChanged: () => advance(async () => {
      await chrome.alarms.clear(AIA_PROBE_ALARM);
      await chrome.storage.session.remove(stateKey);
      await identify();
    }),
    tick: () => advance(async () => {
      const run = await getRun();
      if (!run || !('session' in run) || !(await isEnabled())) return;
      const previous = run.session;
      const observed = await findAiaPageSession(previous.tabId);
      await check(refreshAiaSession(previous, observed));
    }),
    tabDeparted: (tabId: number) => advance(async () => {
      const run = await getRun();
      if (run && 'session' in run && run.session.tabId === tabId && await isEnabled()) {
        await stop(new AiaSessionError('原友邦标签页已关闭或离开友邦系统'));
      }
    })
  };
}
