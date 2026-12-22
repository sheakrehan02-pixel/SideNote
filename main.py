#!/usr/bin/env python3
"""
Side Note desktop app: notes when someone's head leaves the screen for several seconds.

The camera part is here. The rules are in attention_rules.py.
It cannot tell cheating from thinking. A person has to look and decide.
"""

import sys
import time

import cv2
import mediapipe as mp
import numpy as np

from attention_rules import LAP_ZONE_Y, AttentionRules, Signals

COLORS = {  # blue, green, red
    "settling": (200, 200, 200),
    "ok": (0, 255, 0),
    "warning": (0, 165, 255),
    "suspicious": (0, 0, 255),
}
LABELS = {"settling": "GETTING READY", "ok": "OK", "warning": "SHORT LOOK AWAY", "suspicious": "LONG LOOK AWAY"}


def head_turn(landmarks):
    """Rough (pitch, yaw), the same formula as website/js/face-engine.js. Not degrees."""
    nose, chin, forehead = landmarks[1], landmarks[152], landmarks[10]
    left_eye, right_eye = landmarks[33], landmarks[263]
    face_width = max(abs(landmarks[454].x - landmarks[234].x), 0.01)
    face_height = max(abs(chin.y - forehead.y), 0.01)
    pitch = (nose.y - forehead.y) / face_height - 0.45
    yaw = (nose.x - (left_eye.x + right_eye.x) / 2) / face_width
    return pitch, yaw


class EyeTracker:
    """Head direction and eye position from MediaPipe Face Mesh."""

    def __init__(self):
        self.mp_face_mesh = mp.solutions.face_mesh
        self.face_mesh = self.mp_face_mesh.FaceMesh(
            max_num_faces=1,
            refine_landmarks=True,
            min_detection_confidence=0.5,
            min_tracking_confidence=0.5,
        )
        self.LEFT_IRIS_INDICES = [474, 475, 476, 477]
        self.RIGHT_IRIS_INDICES = [469, 470, 471, 472]

    def get_iris_center(self, landmarks, iris_indices):
        pts = [landmarks[i] for i in iris_indices]
        return np.mean([p.x for p in pts]), np.mean([p.y for p in pts])

    def get_face_bbox(self, landmarks, h, w):
        xs = [lm.x * w for lm in landmarks]
        ys = [lm.y * h for lm in landmarks]
        pad = 20
        return (
            max(0, int(min(xs)) - pad),
            max(0, int(min(ys)) - pad),
            min(w, int(max(xs)) + pad),
            min(h, int(max(ys)) + pad),
        )

    def process_frame(self, frame, canvas):
        """Returns (pitch, yaw), or None without a face. Draws on canvas."""
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        results = self.face_mesh.process(rgb)
        h, w = frame.shape[:2]
        if not results.multi_face_landmarks:
            return None
        lm = results.multi_face_landmarks[0].landmark
        x_min, y_min, x_max, y_max = self.get_face_bbox(lm, h, w)
        cv2.rectangle(canvas, (x_min, y_min), (x_max, y_max), (0, 255, 0), 2)
        for iris in (self.LEFT_IRIS_INDICES, self.RIGHT_IRIS_INDICES):
            x, y = self.get_iris_center(lm, iris)
            cv2.circle(canvas, (int(x * w), int(y * h)), 5, (0, 0, 255), -1)
        return head_turn(lm)


class HandDetector:
    """Hand landmarks using MediaPipe Hands."""

    def __init__(self):
        self.mp_hands = mp.solutions.hands
        self.hands = self.mp_hands.Hands(
            static_image_mode=False,
            max_num_hands=2,
            min_detection_confidence=0.5,
            min_tracking_confidence=0.5,
        )

    def process_frame(self, frame, canvas):
        """Returns the height of each wrist, 0 at the top. Draws on canvas."""
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        results = self.hands.process(rgb)
        wrists = []
        h, w = frame.shape[:2]
        if results.multi_hand_landmarks:
            for hand_lm in results.multi_hand_landmarks:
                wrists.append(hand_lm.landmark[0].y)
                for pt in hand_lm.landmark:
                    px, py = int(pt.x * w), int(pt.y * h)
                    cv2.circle(canvas, (px, py), 3, (255, 200, 0), -1)
        return wrists


def main():
    print("Side Note desktop. Press r after moving your chair or camera, q to quit.")

    cap = cv2.VideoCapture(0)
    if not cap.isOpened():
        print("Error: could not open the camera")
        sys.exit(1)
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)

    eye_tracker = EyeTracker()
    hand_detector = HandDetector()
    rules = AttentionRules()

    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                print("The camera stopped sending pictures.")
                break
            frame, _ = process(cv2.flip(frame, 1), eye_tracker, hand_detector, rules, time.monotonic())
            cv2.imshow("Side Note", frame)
            key = cv2.waitKey(1) & 0xFF
            if key == ord("r"):
                rules.reset()
            elif key == ord("q"):
                break
    except KeyboardInterrupt:
        pass
    finally:
        cap.release()
        cv2.destroyAllWindows()
        print("Side Note stopped.")


def process(frame, eye_tracker, hand_detector, rules, now):
    """Run one frame through the trackers and the rules, and draw the panel."""
    clean = frame.copy()  # so marks drawn for one tracker never confuse the other
    face = eye_tracker.process_frame(clean, frame)
    wrists = hand_detector.process_frame(clean, frame)
    result = rules.update(
        Signals(
            face_visible=face is not None,
            pitch=face[0] if face else None,
            yaw=face[1] if face else None,
            wrist_heights=wrists,
        ),
        now,
    )
    return draw_panel(frame, result), result


def draw_panel(frame, result):
    """Returns the picture with the status written underneath, so it never hides the face."""
    h, w = frame.shape[:2]
    font = cv2.FONT_HERSHEY_SIMPLEX
    lap_y = int(LAP_ZONE_Y * h)
    cv2.line(frame, (0, lap_y), (w, lap_y), (200, 200, 200), 1)
    cv2.putText(frame, "hands below here count as low", (8, lap_y - 6), font, 0.4, (200, 200, 200), 1, cv2.LINE_AA)
    panel = np.full((110, w, 3), (50, 40, 40), dtype=np.uint8)
    cv2.putText(panel, LABELS[result.status], (12, 32), font, 0.8, COLORS[result.status], 2, cv2.LINE_AA)
    for i, line in enumerate((result.messages + result.notes)[:3]):
        cv2.putText(panel, line, (12, 58 + i * 20), font, 0.5, (220, 220, 220), 1, cv2.LINE_AA)
    return np.vstack([frame, panel])


if __name__ == "__main__":
    main()
