#!/usr/bin/env bash
source ./lib.sh

deploy_app() {
    # decoy_step should never link
    format_tag "prod"
    ./helper.sh "ok"
}

deploy_app
