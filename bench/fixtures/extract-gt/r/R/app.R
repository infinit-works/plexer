source("R/helpers.R")
source("R/classes.R")
run_pipeline <- function(items) {
  # DecoyRepo$save("ignored")
  repo <- DiskRepo$new()
  repo$save("direct")
  create_builder()$with_tag("v1")$build()$save("fluent")
  apply_cb(items, normalize_val)
}
