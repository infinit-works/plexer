class PipelineClient {
    send(msg) {
        return String(msg).trim();
    }
}
function createPipeline() {
    return new PipelineClient();
}
exports.VERSION = 1;
module.exports = { PipelineClient, createPipeline };
