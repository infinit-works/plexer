normalize_val <- function(x) {
  trimws(x)
}
apply_cb <- function(xs, fn) {
  lapply(xs, function(item) fn(item))
}
