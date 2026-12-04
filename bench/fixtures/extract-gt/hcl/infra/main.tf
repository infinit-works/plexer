# decoy_bucket must never link
module "vpc" {
  source = "./modules/vpc"
}

resource "aws_s3_bucket" "assets" {}

variable "env" {}

output "bucket_name" {
  value = "assets"
}
