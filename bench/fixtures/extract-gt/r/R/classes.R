BaseRepo <- R6::R6Class("BaseRepo",
  public = list(
    save = function(v) { TRUE }
  )
)
DiskRepo <- R6::R6Class("DiskRepo",
  inherit = BaseRepo,
  public = list(
    save = function(v) {
      super$save(v)
    }
  )
)
Builder <- R6::R6Class("Builder",
  public = list(
    with_tag = function(t) { self },
    build = function() { DiskRepo$new() }
  )
)
create_builder <- function() {
  Builder$new()
}
