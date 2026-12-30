//! Single-slot latest-frame mailbox shared between a persistent capture stream
//! thread and capture callers. Supports first-frame waiting, `capture_after`
//! freshness fences, and instant stream-ended wakeups.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug)]
pub struct LatestFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub received_at: Instant,
    pub captured_at_ms: i64,
}

#[derive(Default)]
pub struct FrameSlot {
    latest: Mutex<Option<Arc<LatestFrame>>>,
    ready: Condvar,
    pub ended: AtomicBool,
}

impl FrameSlot {
    pub fn publish(&self, width: u32, height: u32, rgba: Vec<u8>) {
        let frame = Arc::new(LatestFrame {
            width,
            height,
            rgba,
            received_at: Instant::now(),
            captured_at_ms: chrono::Utc::now().timestamp_millis(),
        });
        let mut guard = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(frame);
        self.ready.notify_all();
    }

    pub fn end(&self) {
        self.ended.store(true, Ordering::SeqCst);
        let _guard = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        self.ready.notify_all();
    }

    /// Waits up to `limit` for a frame (optionally strictly newer than `after`).
    /// Returns immediately if the stream has ended.
    pub fn wait_frame(
        &self,
        limit: Duration,
        after: Option<Instant>,
    ) -> Option<Arc<LatestFrame>> {
        let deadline = Instant::now() + limit;
        let mut guard = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(frame) = guard.as_ref() {
                let fresh = after.is_none_or(|fence| frame.received_at >= fence);
                if fresh {
                    return Some(Arc::clone(frame));
                }
            }
            if self.ended.load(Ordering::SeqCst) {
                return None;
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next_guard, _) = self
                .ready
                .wait_timeout(guard, deadline.saturating_duration_since(now))
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slot_wakes_on_publish_and_honors_after_fence() {
        let slot = Arc::new(FrameSlot::default());
        slot.publish(2, 2, vec![255; 16]);
        let f1 = slot
            .wait_frame(Duration::from_millis(50), None)
            .expect("first frame");
        assert_eq!(f1.width, 2);

        let fence = Instant::now() + Duration::from_millis(5);
        let slot_bg = Arc::clone(&slot);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            slot_bg.publish(4, 4, vec![128; 64]);
        });
        let f2 = slot
            .wait_frame(Duration::from_millis(250), Some(fence))
            .expect("fresh frame");
        assert_eq!(f2.width, 4);
        handle.join().unwrap();
    }

    #[test]
    fn slot_unblocks_immediately_when_stream_ends() {
        let slot = Arc::new(FrameSlot::default());
        let slot_bg = Arc::clone(&slot);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            slot_bg.end();
        });
        let started = Instant::now();
        assert!(slot.wait_frame(Duration::from_secs(2), None).is_none());
        assert!(started.elapsed() < Duration::from_millis(500));
    }
}
