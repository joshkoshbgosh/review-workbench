;;; review-workbench-test.el --- ERT tests for review-workbench Elisp adapters -*- lexical-binding: t; -*-

;;; Code:

(require 'ert)
(require 'cl-lib)
(require 'effect-ui)
(require 'review-workbench)

(defun review-workbench-test--make-conn ()
  (let* ((sent '())
         (conn (effect-ui-connection-create
                :send-fn (lambda (line) (push line sent)))))
    (effect-ui-commands-attach-handlers conn)
    (review-workbench-register-handlers)
    (list conn (lambda ()
                 (mapcar (lambda (l)
                           (effect-ui-protocol-decode (string-trim-right l "\n")))
                         (nreverse (copy-sequence sent)))))))

(ert-deftest review-workbench-rpc-capability-boundary ()
  "Verify only registered review.* RPCs run and arbitrary eval is rejected."
  (pcase-let ((`(,conn ,get-msgs) (review-workbench-test--make-conn)))
    (unwind-protect
        (progn
          (effect-ui-protocol-feed
           conn
           (effect-ui-protocol-encode
            '((op . "cmd") (reqId . "r1") (mountId . "m1")
              (method . "eval") (args . ((form . "(message \"bad\")"))))))
          (effect-ui-protocol-feed
           conn
           (effect-ui-protocol-encode
            '((op . "cmd") (reqId . "r2") (mountId . "m1")
              (method . "review.listAgentSessions") (args . ()))))
          (let ((msgs (funcall get-msgs)))
            (should (= (length msgs) 2))
            (should (equal (alist-get 'code (nth 0 msgs)) "UNKNOWN_METHOD"))
            (should (equal (alist-get 'op (nth 1 msgs)) "cmdResult"))))
      (review-workbench-unregister-handlers))))

(ert-deftest review-workbench-diff-review-path-validation ()
  "Verify repo-relative path validation rejects traversal and absolute paths."
  (should (equal (review-workbench-diff-review--validate-relpath "src/main.ts")
                 "src/main.ts"))
  (should-error (review-workbench-diff-review--validate-relpath "../etc/passwd"))
  (should-error (review-workbench-diff-review--validate-relpath "/etc/passwd"))
  (should-error (review-workbench-diff-review--validate-relpath "")))

(ert-deftest review-workbench-agent-shell-delivery-and-unavailable ()
  "Verify agent-shell delivery runs inside target buffer and handles unavailable sessions."
  (pcase-let ((`(,conn ,get-msgs) (review-workbench-test--make-conn)))
    (let ((agent-buf (generate-new-buffer "*agent-shell-test*"))
          (delivered nil)
          (delivered-in-buf nil))
      (unwind-protect
          (progn
            (with-current-buffer agent-buf
              (setq-local default-directory "/tmp/demo-wt/"))
            (cl-letf (((symbol-function 'agent-shell-buffers)
                       (lambda () (list agent-buf)))
                      ((symbol-function 'agent-shell-session-id)
                       (lambda (&rest _) "sess-123"))
                      ((symbol-function 'agent-shell-initialized-p)
                       (lambda (&rest _) t))
                      ((symbol-function 'agent-shell-status)
                       (lambda (&rest _) 'ready))
                      ((symbol-function 'agent-shell-cwd)
                       (lambda () (expand-file-name default-directory)))
                      ((symbol-function 'agent-shell-get-config)
                       (lambda (_) '((:identifier . claude-code))))
                      ((symbol-function 'agent-shell-prompt-queue)
                       (lambda (prompt)
                         (setq delivered prompt
                               delivered-in-buf (current-buffer)))))
              ;; 1. List sessions
              (effect-ui-protocol-feed
               conn
               (effect-ui-protocol-encode
                '((op . "cmd") (reqId . "s1") (mountId . "m1")
                  (method . "review.listAgentSessions") (args . ()))))
              ;; 2. Deliver handoff to live buffer
              (effect-ui-protocol-feed
               conn
               (effect-ui-protocol-encode
                '((op . "cmd") (reqId . "s2") (mountId . "m1")
                  (method . "review.deliverHandoff")
                  (args . ((bufferName . "*agent-shell-test*")
                           (sessionId . "sess-123")
                           (cwd . "/tmp/demo-wt")
                           (message . "Review feedback for abc1234"))))))
              (should (equal delivered "Review feedback for abc1234"))
              (should (eq delivered-in-buf agent-buf))
              ;; 3. Kill buffer -> subsequent delivery returns SESSION_UNAVAILABLE
              (kill-buffer agent-buf)
              (effect-ui-protocol-feed
               conn
               (effect-ui-protocol-encode
                '((op . "cmd") (reqId . "s3") (mountId . "m1")
                  (method . "review.deliverHandoff")
                  (args . ((bufferName . "*agent-shell-test*")
                           (sessionId . "sess-123")
                           (cwd . "/tmp/demo-wt")
                           (message . "Retry after death")))))))
            (let ((msgs (funcall get-msgs)))
              (should (= (length msgs) 3))
              (should (equal (alist-get 'op (nth 0 msgs)) "cmdResult"))
              (should (equal (alist-get 'op (nth 1 msgs)) "cmdResult"))
              (should (equal (alist-get 'transport (alist-get 'value (nth 1 msgs))) "agent-shell"))
              (should (equal (alist-get 'op (nth 2 msgs)) "cmdError"))
              (should (equal (alist-get 'code (nth 2 msgs)) "SESSION_UNAVAILABLE"))))
        (when (buffer-live-p agent-buf) (kill-buffer agent-buf))
        (review-workbench-unregister-handlers)))))

(provide 'review-workbench-test)
;;; review-workbench-test.el ends here
