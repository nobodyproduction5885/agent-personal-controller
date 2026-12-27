using System.Collections.ObjectModel;
using System.Globalization;
using System.Windows;
using System.Windows.Controls;

namespace AgentPersonalController.TestFixture;

public partial class MainWindow : Window
{
    private int safeInvokeCount;

    public ObservableCollection<string> ScrollRows { get; } = new(
        Enumerable.Range(1, 60).Select(index => $"Synthetic scroll row {index:00}"));

    public MainWindow()
    {
        InitializeComponent();
        var requestedTitle = Environment.GetEnvironmentVariable("APC_TEST_FIXTURE_TITLE")?.Trim();
        if (!string.IsNullOrEmpty(requestedTitle) && requestedTitle.StartsWith("APC Demo Target - ", StringComparison.Ordinal))
        {
            Title = requestedTitle;
        }
        DataContext = this;
        UpdatePatternState();
    }

    private void SafeButton_Click(object sender, RoutedEventArgs e)
    {
        safeInvokeCount += 1;
        FixtureState.Text = $"Safe invoke count: {safeInvokeCount}";
    }

    private void FixtureToggle_Changed(object sender, RoutedEventArgs e) => UpdatePatternState();

    private void FixtureList_SelectionChanged(object sender, SelectionChangedEventArgs e) => UpdatePatternState();

    private void FixtureTree_ExpandedOrCollapsed(object sender, RoutedEventArgs e) => UpdatePatternState();

    private void FixtureScroll_ScrollChanged(object sender, ScrollChangedEventArgs e) => UpdatePatternState();

    private void UpdatePatternState()
    {
        if (FixturePatternState is null ||
            FixtureToggle is null ||
            FixtureList is null ||
            FixtureTreeParent is null ||
            FixtureScroll is null)
        {
            return;
        }

        var toggle = FixtureToggle.IsChecked switch
        {
            true => "On",
            false => "Off",
            null => "Indeterminate",
        };
        var selected = (FixtureList.SelectedItem as ListBoxItem)?.Content?.ToString() ?? "none";
        var tree = FixtureTreeParent.IsExpanded ? "Expanded" : "Collapsed";
        var scroll = FixtureScroll.VerticalOffset.ToString("F2", CultureInfo.InvariantCulture);
        FixturePatternState.Text = $"Toggle={toggle}; Selection={selected}; Tree={tree}; Scroll={scroll}";
    }
}
