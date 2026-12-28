// The local database, and an empty one for Atlas to work with
env "local" {
  url = "postgres://postgres:liftoff@localhost:55432/webshop_dev?sslmode=disable"
  dev = "docker://postgres/16/dev"
  migration {
    dir = "file://migrations"
  }
}
