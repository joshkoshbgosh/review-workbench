;;; review-workbench-agent-shell.el --- agent-shell adapter for review-workbench -*- lexical-binding: t; -*-

;; Copyright (C) 2026
;; Version: 0.1.0
;; Package-Requires: ((emacs "29.1"))
;; Keywords: tools, processes

;;; Commentary:
;; Adapter between `review-workbench' and `agent-shell' (audited commit
;; 6bb0e283d5a80688b451ce72ad1ff4034be3f3a3).
;;
;; Architectural boundaries preserved:
;; - Uses stable public `agent-shell' APIs: `agent-shell-buffers',
;;   `agent-shell-session-id', `agent-shell-initialized-p',
;;   `agent-shell-status', `agent-shell-cwd', `agent-shell-get-config',
;;   `agent-shell-prompt-queue', `agent-shell-insert',
;;   `agent-shell-subscribe-to', `agent-shell-unsubscribe'.
;; - Always wraps `agent-shell-cwd', `agent-shell-prompt-queue',
;;   `agent-shell-insert', and `agent-shell-unsubscribe' in
;;   `with-current-buffer' to avoid the viewport `:submit'/`no-focus' gotcha
;;   and buffer-local state assumptions discovered in M0.
;; - Explicitly NEVER overrides or hijacks
;;   `agent-shell-permission-responder-function' — ACP mid-turn permissions
;;   remain strictly separate from post-edit code review verdicts.

;;; Code:

(require 'cl-lib)
(require 'map)
(require 'subr-x)

(declare-function agent-shell-buffers "agent-shell" ())
(declare-function agent-shell-session-id "agent-shell" (&key shell-buffer))
(declare-function agent-shell-initialized-p "agent-shell" (&key shell-buffer))
(declare-function agent-shell-status "agent-shell" (&key shell-buffer))
(declare-function agent-shell-cwd "agent-shell-project" ())
(declare-function agent-shell-get-config "agent-shell" (buffer))
(declare-function agent-shell-prompt-queue "agent-shell-prompt-queue" (prompt))
(declare-function agent-shell-insert "agent-shell" (&key text submit no-focus shell-buffer))
(declare-function agent-shell-subscribe-to "agent-shell" (&key shell-buffer event on-event))
(declare-function agent-shell-unsubscribe "agent-shell" (&key subscription))

(defvar review-workbench-agent-shell--subscriptions (make-hash-table :test 'eq)
  "Map of shell buffer -> subscription token registered by `review-workbench'.")

(defun review-workbench-agent-shell--process-live-p (buf)
  "Return non-nil if BUF's underlying agent process (if observable) is alive."
  (when (buffer-live-p buf)
    (with-current-buffer buf
      (let* ((proc (get-buffer-process buf))
             (state (and (boundp 'agent-shell--state) agent-shell--state))
             (client (and state (map-elt state :client)))
             (client-proc (and client (map-elt client :process))))
        (cond
         ((processp client-proc) (process-live-p client-proc))
         ((processp proc) (process-live-p proc))
         ;; If neither process handle is present, trust initialized status.
         ((fboundp 'agent-shell-initialized-p)
          (ignore-errors (agent-shell-initialized-p :shell-buffer buf)))
         (t t))))))

(defun review-workbench-agent-shell--describe-buffer (buf)
  "Return an alist matching `AgentSessionInfo' schema for live agent BUF."
  (with-current-buffer buf
    (let* ((cfg (and (fboundp 'agent-shell-get-config)
                     (ignore-errors (agent-shell-get-config buf))))
           (ident (or (and cfg (map-elt cfg :identifier)) "agent-shell"))
           (harness (if (symbolp ident) (symbol-name ident) (format "%s" ident)))
           (session-id (and (fboundp 'agent-shell-session-id)
                            (ignore-errors (agent-shell-session-id :shell-buffer buf))))
           (cwd (or (and (fboundp 'agent-shell-cwd)
                         (ignore-errors (agent-shell-cwd)))
                    (expand-file-name default-directory)))
           (init (and (fboundp 'agent-shell-initialized-p)
                      (not (null (ignore-errors (agent-shell-initialized-p :shell-buffer buf))))))
           (alive (review-workbench-agent-shell--process-live-p buf))
           (raw-status (and alive (fboundp 'agent-shell-status)
                            (ignore-errors (agent-shell-status :shell-buffer buf))))
           (status (cond
                    ((not alive) "unavailable")
                    ((eq raw-status 'busy) "busy")
                    ((eq raw-status 'blocked) "blocked")
                    ((eq raw-status 'ready) "ready")
                    (t "ready"))))
      `((harness . ,harness)
        (sessionId . ,(or session-id :null))
        (bufferName . ,(buffer-name buf))
        (cwd . ,(directory-file-name (expand-file-name cwd)))
        (status . ,status)
        (initialized . ,(if init t :false))))))

(defun review-workbench-agent-shell-list-sessions (&optional cwd)
  "Return a vector of `AgentSessionInfo' alists for live `agent-shell' sessions.
When CWD is non-nil, filter to sessions matching CWD."
  (if (not (fboundp 'agent-shell-buffers))
      []
    (let* ((norm-cwd (and (stringp cwd) (> (length cwd) 0)
                          (directory-file-name (expand-file-name cwd))))
           (results nil))
      (dolist (buf (agent-shell-buffers))
        (when (buffer-live-p buf)
          (let ((info (review-workbench-agent-shell--describe-buffer buf)))
            (when (or (null norm-cwd)
                      (string= (alist-get 'cwd info) norm-cwd))
              (push info results)))))
      (vconcat (nreverse results)))))

(defun review-workbench-agent-shell--resolve-buffer (buffer-name session-id cwd)
  "Resolve target live `agent-shell' buffer by BUFFER-NAME, SESSION-ID, or CWD."
  (let ((buf (and (stringp buffer-name) (get-buffer buffer-name))))
    (or (and buf (buffer-live-p buf) buf)
        (when (fboundp 'agent-shell-buffers)
          (cl-find-if
           (lambda (candidate)
             (and (buffer-live-p candidate)
                  (let ((info (review-workbench-agent-shell--describe-buffer candidate)))
                    (or (and (stringp session-id)
                             (equal (alist-get 'sessionId info) session-id))
                        (and (stringp cwd)
                             (equal (alist-get 'cwd info)
                                    (directory-file-name (expand-file-name cwd))))))))
           (agent-shell-buffers))))))

(defun review-workbench-agent-shell-deliver (args)
  "Deliver structured review handoff ARGS to the resolved `agent-shell' buffer.
Returns a receipt alist on success, or signals `(:unavailable REASON)'."
  (let* ((buffer-name (alist-get 'bufferName args))
         (session-id (alist-get 'sessionId args))
         (cwd (alist-get 'cwd args))
         (message-text (alist-get 'message args))
         (buf (review-workbench-agent-shell--resolve-buffer buffer-name session-id cwd)))
    (unless (and (stringp message-text) (> (length message-text) 0))
      (error "Handoff message must be a non-empty string"))
    (unless (and buf (buffer-live-p buf))
      (throw 'review-workbench-session-unavailable
             (format "No live agent-shell buffer found (buffer=%S session=%S cwd=%S)"
                     buffer-name session-id cwd)))
    (unless (review-workbench-agent-shell--process-live-p buf)
      (throw 'review-workbench-session-unavailable
             (format "Agent process for %s is no longer running" (buffer-name buf))))
    (with-current-buffer buf
      (let* ((status (and (fboundp 'agent-shell-status)
                          (ignore-errors (agent-shell-status :shell-buffer buf))))
             (queued (not (eq status 'ready))))
        (cond
         ;; Prefer `agent-shell-prompt-queue' when busy or available so busy
         ;; agents cleanly enqueue without failing with "Busy, try later".
         ((fboundp 'agent-shell-prompt-queue)
          (agent-shell-prompt-queue message-text))
         ((fboundp 'agent-shell-insert)
          (when queued
            (throw 'review-workbench-session-unavailable
                   (format "Agent buffer %s is %s and prompt queue is unavailable"
                           (buffer-name buf) status)))
          (agent-shell-insert :text message-text :submit t :no-focus t :shell-buffer buf))
         (t
          (throw 'review-workbench-session-unavailable
                 "Neither agent-shell-prompt-queue nor agent-shell-insert is available")))
        `((deliveredAt . ,(format-time-string "%FT%T%z"))
          (transport . "agent-shell")
          (queued . ,(if queued t :false))
          (sessionId . ,(or (and (fboundp 'agent-shell-session-id)
                                 (ignore-errors (agent-shell-session-id :shell-buffer buf)))
                            :null))
          (bufferName . ,(buffer-name buf)))))))

(defun review-workbench-agent-shell-open-buffer (args)
  "Switch to the resolved `agent-shell' buffer from ARGS."
  (let* ((buffer-name (alist-get 'bufferName args))
         (session-id (alist-get 'sessionId args))
         (cwd (alist-get 'cwd args))
         (buf (review-workbench-agent-shell--resolve-buffer buffer-name session-id cwd)))
    (unless (and buf (buffer-live-p buf))
      (throw 'review-workbench-session-unavailable
             (format "Agent buffer not found (buffer=%S session=%S)" buffer-name session-id)))
    (unless noninteractive
      (pop-to-buffer buf))
    t))

(defun review-workbench-agent-shell-watch (buf callback)
  "Subscribe CALLBACK to lifecycle events (`turn-complete', `error', `clean-up') on BUF."
  (when (and (buffer-live-p buf) (fboundp 'agent-shell-subscribe-to))
    (review-workbench-agent-shell-unwatch buf)
    (let ((tok (agent-shell-subscribe-to
                :shell-buffer buf
                :event nil
                :on-event (lambda (ev)
                            (let ((kind (alist-get :event ev)))
                              (when (memq kind '(turn-complete error clean-up))
                                (funcall callback buf kind (alist-get :data ev))))))))
      (puthash buf tok review-workbench-agent-shell--subscriptions)
      tok)))

(defun review-workbench-agent-shell-unwatch (buf)
  "Unsubscribe `review-workbench' listener from BUF safely inside `with-current-buffer'."
  (when-let* ((tok (gethash buf review-workbench-agent-shell--subscriptions)))
    (remhash buf review-workbench-agent-shell--subscriptions)
    (when (and (buffer-live-p buf) (fboundp 'agent-shell-unsubscribe))
      (with-current-buffer buf
        (ignore-errors (agent-shell-unsubscribe :subscription tok))))))

(provide 'review-workbench-agent-shell)
;;; review-workbench-agent-shell.el ends here
