;;; review-workbench.el --- Emacs host & RPC wiring for review-workbench -*- lexical-binding: t; -*-

;; Copyright (C) 2026
;; Version: 0.1.0
;; Package-Requires: ((emacs "29.1"))
;; Keywords: vc, tools, processes

;;; Commentary:
;; Entry point for `review-workbench'. Registers strictly capability-scoped
;; host RPC handlers on `effect-ui-commands' (never arbitrary `eval') so the
;; Effect UI Review Workbench can open native `diff-review' source buffers and
;; coordinate structured handoffs with `agent-shell'.

;;; Code:

(require 'effect-ui)
(require 'effect-ui-commands)
(require 'effect-ui-protocol)
(require 'review-workbench-diff-review)
(require 'review-workbench-agent-shell)

(defgroup review-workbench nil
  "Agent-native code review workbench built on diff-review and effect-ui."
  :group 'tools
  :prefix "review-workbench-")

(defcustom review-workbench-package-root
  (let* ((this-file (or load-file-name buffer-file-name))
         (elisp-dir (and this-file (file-name-directory this-file))))
    (and elisp-dir (expand-file-name ".." elisp-dir)))
  "Root directory of `review-workbench' containing `src/Daemon.ts'."
  :type '(choice (const :tag "Auto-detect" nil) directory)
  :group 'review-workbench)

(defcustom review-workbench-node-command '("node")
  "Node.js command prefix used to run the `review-workbench' runtime."
  :type '(repeat string)
  :group 'review-workbench)

(defcustom review-workbench-state-dir nil
  "Optional override for the durable orchestration state directory."
  :type '(choice (const :tag "Default XDG state dir" nil) directory)
  :group 'review-workbench)

(defvar review-workbench--connection nil
  "Active `effect-ui-connection' for the review workbench, if running.")

(defun review-workbench-register-handlers ()
  "Register the 5 capability-scoped `review.*' RPC handlers on `effect-ui-commands'."
  (effect-ui-commands-register
   "review.openReview"
   (lambda (conn req-id _mount-id args)
     (let ((review-file (alist-get 'reviewFilePath args)))
       (review-workbench-diff-review-open review-file)
       (effect-ui-protocol-send-cmd-result conn req-id t))))

  (effect-ui-commands-register
   "review.openAnchor"
   (lambda (conn req-id _mount-id args)
     (let ((review-file (alist-get 'reviewFilePath args))
           (relpath (alist-get 'path args))
           (start-line (alist-get 'startLine args))
           (comment-id (alist-get 'commentId args)))
       (review-workbench-diff-review-open-anchor
        review-file relpath start-line comment-id)
       (effect-ui-protocol-send-cmd-result conn req-id t))))

  (effect-ui-commands-register
   "review.listAgentSessions"
   (lambda (conn req-id _mount-id args)
     (let ((cwd (alist-get 'cwd args)))
       (effect-ui-protocol-send-cmd-result
        conn req-id (review-workbench-agent-shell-list-sessions cwd)))))

  (effect-ui-commands-register
   "review.deliverHandoff"
   (lambda (conn req-id _mount-id args)
     (let ((err-msg nil))
       (let ((res (catch 'review-workbench-session-unavailable
                    (review-workbench-agent-shell-deliver args))))
         (if (stringp res)
             (setq err-msg res)
           (effect-ui-protocol-send-cmd-result conn req-id res)))
       (when err-msg
         (effect-ui-protocol-send-cmd-error
          conn req-id "SESSION_UNAVAILABLE" err-msg)))))

  (effect-ui-commands-register
   "review.openAgentBuffer"
   (lambda (conn req-id _mount-id args)
     (let ((res (catch 'review-workbench-session-unavailable
                  (review-workbench-agent-shell-open-buffer args))))
       (if (stringp res)
           (effect-ui-protocol-send-cmd-error
            conn req-id "SESSION_UNAVAILABLE" res)
         (effect-ui-protocol-send-cmd-result conn req-id t))))))

(defun review-workbench-unregister-handlers ()
  "Unregister all `review.*' RPC handlers from `effect-ui-commands'."
  (dolist (method '("review.openReview"
                    "review.openAnchor"
                    "review.listAgentSessions"
                    "review.deliverHandoff"
                    "review.openAgentBuffer"))
    (effect-ui-commands-unregister method)))

;;;###autoload
(defun review-workbench ()
  "Start the `review-workbench' supervisory workbench over stdio."
  (interactive)
  (review-workbench-register-handlers)
  (unless review-workbench-package-root
    (user-error "Cannot locate review-workbench root; set `review-workbench-package-root'"))
  (let* ((daemon-script (expand-file-name "src/Daemon.ts" review-workbench-package-root))
         (cmd (append review-workbench-node-command
                      (list daemon-script "--stdio")
                      (when review-workbench-state-dir
                        (list "--state-dir" (expand-file-name review-workbench-state-dir))))))
    (setq review-workbench--connection
          (effect-ui-start-process "review-workbench" cmd))))

;;;###autoload
(defun review-workbench-connect-daemon (&optional socket-path)
  "Connect to a shared `review-workbench' Unix socket daemon at SOCKET-PATH."
  (interactive)
  (review-workbench-register-handlers)
  (let ((path (or socket-path (effect-ui-default-socket-path))))
    (unless (file-exists-p path)
      (user-error "review-workbench daemon socket not found at %s" path))
    (setq review-workbench--connection
          (effect-ui-connect-socket "review-workbench-daemon" path))))

;;;###autoload
(defun review-workbench-stop ()
  "Stop the active `review-workbench' workbench connection."
  (interactive)
  (when review-workbench--connection
    (let ((proc (effect-ui-connection-process review-workbench--connection)))
      (when (and proc (process-live-p proc))
        (delete-process proc)))
    (setq review-workbench--connection nil)))

(provide 'review-workbench)
;;; review-workbench.el ends here
