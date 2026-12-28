using System.Reflection;
using DbUp;

var result = DeployChanges.To
    .SqlDatabase(args[0])
    .WithScriptsEmbeddedInAssembly(Assembly.GetExecutingAssembly())
    .WithVariable("Owner", "WebShop")
    .WithTransactionPerScript()
    .LogToConsole()
    .Build()
    .PerformUpgrade();
return result.Successful ? 0 : 1;
