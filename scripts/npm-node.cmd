@echo off
rem Use npm's Node executable even if an ancestor project adds a node shim to PATH.
"%npm_node_execpath%" %*
exit /b %errorlevel%
