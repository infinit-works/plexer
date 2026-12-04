module Main where

import qualified App.Auth as A

runApp x = A.verifyToken x
-- decoyVerify x must never link
