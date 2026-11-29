;;; review-workbench-diff-review.el --- Native diff-review bridge & shim -*- lexical-binding: t; -*-

;; Copyright (C) 2026
;; Version: 0.1.0
;; Package-Requires: ((emacs "29.1"))
;; Keywords: vc, tools

;;; Commentary:
;; Bridges `review-workbench' supervisory UI actions into native
;; `diff-review' source buffers without replacing or mutating `diff-review's
;; overlays, major modes, LSP, xref, or Evil bindings.
;;
;; Upstream compatibility strategy (ADR-004):
;; - Prefers documented public `diff-review' APIs (`diff-review-goto-file',
;;   `diff-review-goto-comment', `diff-review-branch-file') whenever present.
;; - Isolates temporary private fallbacks for unpatched `diff-review'
;;   (`49cba292bb933e2a1a90f61145e29311636544ae') in the clearly marked
;;   compatibility shim section below. Remove the shim once upstream
;;   `0002-public-programmatic-api-and-hooks.patch' is merged.

;;; Code:

(require 'cl-lib)
(require 'subr-x)

(declare-function diff-review-find-file "diff-review" (file &optional root base head))
(declare-function diff-review-goto-file "diff-review" (review path &optional line))
(declare-function diff-review-goto-comment "diff-review" (review comment-id))
(declare-function diff-review--open "diff-review" (index))
(declare-function diff-review--file-index "diff-review" (path))
(declare-function diff-review--goto-comment "diff-review" (id))
(declare-function diff-review--goto-line "diff-review" (line))

(defun review-workbench-diff-review--validate-relpath (relpath)
  "Validate that RELPATH is a safe repo-relative path string."
  (unless (and (stringp relpath) (> (length relpath) 0))
    (error "Invalid repo-relative path: %S" relpath))
  (when (or (file-name-absolute-p relpath)
            (string-search "\0" relpath)
            (string-match-p "\\`\\.\\./\\|/\\.\\./\\|/\\.\\.\\'\\|\\`\\.\\.\\'" relpath))
    (error "Unsafe repo-relative path: %s" relpath))
  relpath)

(defun review-workbench-diff-review--ensure-loaded ()
  "Ensure `diff-review' feature is loaded."
  (unless (featurep 'diff-review)
    (unless (require 'diff-review nil t)
      (error "diff-review is not installed or not on `load-path'"))))

(defun review-workbench-diff-review-open (review-file)
  "Open REVIEW-FILE in native `diff-review-mode' and return its buffer."
  (unless (and (stringp review-file) (file-exists-p review-file))
    (error "Review file does not exist: %S" review-file))
  (review-workbench-diff-review--ensure-loaded)
  (let ((abs (expand-file-name review-file)))
    (or (get-file-buffer abs)
        (save-window-excursion
          (diff-review-find-file abs)
          (current-buffer)))
    (let ((buf (get-file-buffer abs)))
      (unless noninteractive
        (pop-to-buffer buf))
      buf)))

;; -----------------------------------------------------------------------------
;; Isolated Compatibility Shim for Unpatched diff-review (commit 49cba292)
;; Private symbols touched ONLY here:
;; - `diff-review--goto-comment'
;; - `diff-review--file-index'
;; - `diff-review--open'
;; - `diff-review--goto-line'
;; Remove once upstream Patch 0002 lands.
;; -----------------------------------------------------------------------------

(defun review-workbench-diff-review--shim-open-anchor (review-buf relpath start-line comment-id)
  "Navigate inside REVIEW-BUF to COMMENT-ID or RELPATH:START-LINE using private shim."
  (with-current-buffer review-buf
    (cond
     ((and (stringp comment-id) (> (length comment-id) 0)
           (fboundp 'diff-review--goto-comment))
      (diff-review--goto-comment comment-id))
     ((and (fboundp 'diff-review--file-index)
           (fboundp 'diff-review--open))
      (let ((idx (diff-review--file-index relpath)))
        (if idx
            (progn
              (diff-review--open idx)
              (when (and (integerp start-line) (> start-line 0)
                         (fboundp 'diff-review--goto-line))
                (diff-review--goto-line start-line)))
          ;; Fallback: open file directly from review root without losing major mode.
          (let* ((root (or (and (boundp 'diff-review--root) diff-review--root)
                           default-directory))
                 (full (expand-file-name relpath root)))
            (when (file-exists-p full)
              (find-file-other-window full)
              (when (and (integerp start-line) (> start-line 0))
                (goto-char (point-min))
                (forward-line (1- start-line))))))))
     (t
      (error "diff-review navigation APIs unavailable in this checkout")))))

(defun review-workbench-diff-review-open-anchor (review-file relpath &optional start-line comment-id)
  "Open native `diff-review' source buffer for REVIEW-FILE at RELPATH:START-LINE or COMMENT-ID."
  (review-workbench-diff-review--validate-relpath relpath)
  (let ((review-buf (review-workbench-diff-review-open review-file)))
    (cond
     ((and (stringp comment-id) (> (length comment-id) 0)
           (fboundp 'diff-review-goto-comment))
      (diff-review-goto-comment review-buf comment-id))
     ((fboundp 'diff-review-goto-file)
      (diff-review-goto-file review-buf relpath start-line))
     (t
      (review-workbench-diff-review--shim-open-anchor
       review-buf relpath start-line comment-id)))
    t))

(provide 'review-workbench-diff-review)
;;; review-workbench-diff-review.el ends here
