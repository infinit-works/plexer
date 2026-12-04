(ns app.core
  (:require [app.db :as db]))

(defn persist-user [name]
  ;; (decoy-save name) must never link
  (db/save-record name))
