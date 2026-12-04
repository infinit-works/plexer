variable "cidr_block" {}

resource "aws_vpc" "main" {}

output "vpc_id" {
  value = "vpc-1"
}
