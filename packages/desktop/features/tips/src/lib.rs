//! Paced one-time tips, as OpenCode Desktop shows them (`packages/app/src/tips/model.ts`,
//! `tips/queue.ts`): a persistent toast with an Install button, at most one a day and the first
//! an hour after the app was first seen, each until it's closed or its button is pressed. What
//! was shown and closed is kept in `opencode.global.dat`'s `tips.queue`, in Desktop's shape, so
//! a state seeded from Desktop carries it. Only a live window with a person at it shows them;
//! host scenes can call [`force`] to show one at once.
//!
//! Paced tips are disabled in this fork: [`poll`] and [`on_focus`] are no-ops, so no tip is ever
//! shown outside scene previews. The state machine is kept for [`force`] and for re-enabling.

#![forbid(unsafe_code)]

pub mod queue;

use std::cell::{Cell, RefCell};
use std::hash::{DefaultHasher, Hash, Hasher};
#[cfg(not(target_arch = "wasm32"))]
use std::sync::OnceLock;

use rune::Tx;
use serde::Deserialize;

pub use queue::Tip;
use queue::{Effect, Event, History};

const GLOBAL: &str = "opencode.global.dat";
const KEY: &str = "tips.queue";

/// Shared by every window for this launch. Only workers initialize it; polls only read it.
#[cfg(not(target_arch = "wasm32"))]
static HEX_INSTALLED: OnceLock<bool> = OnceLock::new();

/// Opaque identity of the host's current route so tip pacing detects navigation between polls
/// without heap allocation or coupling to desktop's `Route` type.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TipRoute(pub u64);

impl TipRoute {
    /// Derives a route key from any hashable host route value.
    pub fn from_hash(route: &(impl Hash + ?Sized)) -> Self {
        let mut hasher = DefaultHasher::new();
        route.hash(&mut hasher);
        Self(hasher.finish())
    }
}

/// Host state and callbacks required by paced one-time tips.
pub trait TipsHost: opencode_kernel::AppEnv {
    fn tips(&self) -> &Tips;
    /// Reads tip state without recording a `Tracked` dependency (used by polls and cache updates).
    fn tips_untracked(&self) -> &Tips {
        self.tips()
    }
    fn tips_mut(&mut self) -> &mut Tips;
    /// Whether the server connection is up (replaces `!crate::reconnect::down(s)`).
    fn is_connected(&self) -> bool;
    /// Whether this window is focused and visible (eligible to display a tip toast).
    fn is_window_open(&self) -> bool;
    /// Whether the pointer cannot hover (`(hover: none)` in `packages/app/src/tips/model.ts`, #64583).
    fn is_touch_device(&self) -> bool {
        false
    }
    /// Opaque key for the currently shown route; changes count as user activity.
    fn route_key(&self) -> TipRoute;
    /// Whether the server's MCP list contains `browse`; `None` until the list has been fetched.
    fn browse_installed(&self) -> Option<bool>;
    /// Requests a refresh of the server's MCP list when the connection comes up.
    fn sync_mcp(&mut self);
    fn read_json(&self, ns: &str, key: &str) -> Option<serde_json::Value>;
    fn write_json(&self, ns: &str, key: &str, val: &serde_json::Value);
    fn show_tip_toast(&mut self, tip: Tip) -> u64;
    fn dismiss_toast(&mut self, id: u64);
    /// Opens the tip's install destination after the user presses its Install button.
    fn open_tip_target(&mut self, tip: Tip, tx: &mut Tx) {
        harness_log::open_url(tx, tip.url());
    }
}

#[derive(Default)]
pub struct Tips {
    state: queue::State,
    history: RefCell<Option<(u64, History)>>,
    route_cache: Cell<Option<(u64, TipRoute)>>,
}

impl Tips {
    /// Returns the cached [`TipRoute`] for `version`, computing and storing it on a miss.
    pub fn cached_route(&self, version: u64, compute: impl FnOnce() -> TipRoute) -> TipRoute {
        if let Some((cached, route)) = self.route_cache.get()
            && cached == version
        {
            return route;
        }
        let route = compute();
        self.route_cache.set(Some((version, route)));
        route
    }

    /// Approximate heap bytes retained by the cached onboarding-tip history.
    pub fn estimated_bytes(&self) -> usize {
        let Ok(hist) = self.history.try_borrow() else {
            return 0;
        };
        let Some((_, h)) = hist.as_ref() else {
            return 0;
        };
        let mut total = h
            .current
            .capacity()
            .saturating_add(h.dismissed.capacity().saturating_mul(size_of::<String>()));
        for d in &h.dismissed {
            total = total.saturating_add(d.capacity());
        }
        total
    }
}

thread_local! {
    // All windows share storage. A write invalidates their cached history, without reading
    // or deserializing tips.queue on every frame of every window.
    // This version is in-process; external writes to tips.queue are picked up the next time a
    // toast is handled (`dismissed`) or a tip is forced.
    static HISTORY_VERSION: Cell<u64> = const { Cell::new(0) };
}

fn ensure_history(host: &dyn TipsHost) {
    let version = HISTORY_VERSION.get();
    let tips = host.tips_untracked();
    if let Some((cached, _)) = &*tips.history.borrow()
        && *cached == version
    {
        return;
    }
    let history = host.read_json(GLOBAL, KEY).and_then(|v| History::deserialize(&v).ok()).unwrap_or_default();
    *tips.history.borrow_mut() = Some((version, history));
}

fn save(host: &dyn TipsHost, history: &History) {
    if let Ok(v) = serde_json::to_value(history) {
        host.write_json(GLOBAL, KEY, &v);
        let version = HISTORY_VERSION.get().wrapping_add(1);
        HISTORY_VERSION.set(version);
        *host.tips_untracked().history.borrow_mut() = Some((version, history.clone()));
    }
}

fn now_ms() -> i64 {
    opencode_platform::wall_ms()
}

/// Steps the tips and carries out what they ask; true when a toast came or went.
fn run(host: &mut dyn TipsHost, event: Event<'_>) -> bool {
    let effects = queue::step(&mut host.tips_mut().state, event);
    apply(host, effects)
}

fn apply(host: &mut dyn TipsHost, effects: Vec<Effect>) -> bool {
    let mut changed = false;
    for effect in effects {
        match effect {
            Effect::SyncMcp => host.sync_mcp(),
            #[cfg(not(target_arch = "wasm32"))]
            Effect::CheckHex => {
                let wake = host.waker();
                if rune::task::spawn("tip-hex", move || {
                    HEX_INSTALLED.get_or_init(hex_client::installed);
                    if let Some(wake) = wake {
                        wake();
                    }
                })
                .is_err()
                {
                    let _ = HEX_INSTALLED.set(false).ok();
                }
            }
            #[cfg(target_arch = "wasm32")]
            Effect::CheckHex => {}
            Effect::Show { tip, history } => {
                let Some(claim) = queue::Claim::take() else { continue };
                if let Some(history) = history.filter(|_| host.persists()) {
                    save(&*host, &history);
                }
                let toast = host.show_tip_toast(tip);
                queue::step(&mut host.tips_mut().state, Event::Opened { tip, toast, claim });
                changed = true;
            }
            Effect::Hide(toast) => {
                host.dismiss_toast(toast);
                changed = true;
            }
            Effect::Write(history) if host.persists() => save(&*host, &history),
            Effect::Write(_) => {}
        }
    }
    changed
}

/// Paced one-time tips are disabled in this fork: polls and focus changes never show a tip.
/// `force` still shows one at once for scene previews.
pub fn poll(_host: &mut dyn TipsHost, _tx: &mut Tx) -> bool {
    false
}

/// Paced one-time tips are disabled in this fork.
pub fn on_focus(_host: &mut dyn TipsHost, _focused: bool) -> bool {
    false
}

/// The person closed toast `toast` (`onDismiss`): its tip is done.
pub fn dismissed(host: &mut dyn TipsHost, toast: u64, _tx: &mut Tx) {
    if !matches!(
        host.tips_untracked().state,
        queue::State::Awake { phase: queue::Phase::Showing { toast: shown, .. }, .. }
            if shown == toast
    ) {
        return;
    }
    ensure_history(&*host);
    let now = now_ms();
    let tips = host.tips_mut();
    let Some((_, history)) = tips.history.get_mut() else {
        return;
    };
    let effects = queue::step(
        &mut tips.state,
        Event::Handled {
            toast,
            history,
            now,
        },
    );
    apply(host, effects);
}

/// The tip's Install: it's done, and its page opens.
pub fn installed(host: &mut dyn TipsHost, toast: u64, tip: Tip, tx: &mut Tx) {
    dismissed(host, toast, tx);
    host.open_tip_target(tip, tx);
}

/// Shows `tip` immediately outside normal pacing (for scene previews).
pub fn force(host: &mut dyn TipsHost, tip: Tip) -> bool {
    run(host, Event::Forced(tip))
}
